"""建立活跃尝试的有界证据上传，并保留重复声明的上传标识。"""

import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from asgiref.sync import sync_to_async
from django.db import connections, transaction
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.execution.attempt_proof import CredentialProofTransport
from srv.execution.native_attempt_access import native_attempt_header_proof, require_native_attempt
from srv.execution.services.attempt_access_orm import AttemptAuthority
from srv.persistence.django_orm import database_utc, lock_native_installation
from srv.persistence.optional_values import ABSENT_TIME
from srv.reports.artifact_orm import (
    native_artifact_store,
    read_native_artifact,
    store_native_artifact,
)
from srv.reports.models import ArtifactPublicationRow, ArtifactRow, AttemptUploadRow
from srv.reports.services.artifact import RAW_KINDS, ArtifactStore, verify
from srv.resources.datasets.services.connected_datasets import protected_subject
from srv.resources.services.content import CHUNK_BYTES, MAX_ATTEMPT_BYTES, upload_metadata
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer


class _UploadRequest(RequestSerializer[dict[str, Any]]):
    leaseToken = serializers.CharField(trim_whitespace=False)
    fencingToken = serializers.IntegerField()
    kind = serializers.CharField(trim_whitespace=False)
    filename = serializers.CharField(trim_whitespace=False)
    contentType = serializers.CharField(trim_whitespace=False)
    sha256 = serializers.CharField(trim_whitespace=False)
    sizeBytes = serializers.IntegerField()
    sensitivity = serializers.CharField(trim_whitespace=False)


def _protected(alias: str, scope: AttemptAuthority) -> bool:
    """用当前尝试冻结的编译快照识别测试用例是否使用受保护数据集，无效快照直接拒绝声明或写入证据。"""
    if scope.job.kind != "TEST":
        return False
    snapshot = read_native_artifact(alias, scope.workspace.business_id, scope.attempt.snapshot_hash)
    try:
        subject = json.loads(snapshot.content)
        canonical_bytes(subject)
        if isinstance(subject, dict):
            return protected_subject(subject)
    except (ValueError, RecursionError):
        pass
    raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid frozen document")


class CreateUpload(NativeMachineAPIView):
    """确认当前租约拥有上传权，限制文件和累计大小，同一声明重放原回执。"""

    body_limit = CHUNK_BYTES

    def post(self, request: Request, attempt_id: str) -> Response:
        """读取租约声明并验证围栏和制品元数据，相同元数据重放原上传标识，新声明则受尝试的文件数及总字节预算限制。"""
        data = self.body(request, "ArtifactUploadRequest", _UploadRequest)
        proof = CredentialProofTransport.parse(
            request.headers.get("Authorization", ""), data["leaseToken"], str(data["fencingToken"])
        )
        scope = require_native_attempt(request, attempt_id, proof)
        state = native_state(request)
        workspace_id = scope.workspace.business_id
        metadata = upload_metadata(data, protected=_protected(state.alias, scope))
        rows = AttemptUploadRow.objects.using(state.alias).filter(
            workspace_id=workspace_id, attempt_id=attempt_id
        )
        previous = list(rows.values_list("business_id", "metadata_json", "size_bytes"))
        identifier = next((item_id for item_id, item, _ in previous if item == metadata), None)
        if identifier is None:
            if (
                len(previous) >= 1000
                or sum(item[2] for item in previous) + data["sizeBytes"] > MAX_ATTEMPT_BYTES
            ):
                raise Problem(413, "UPLOAD_LIMIT", "Attempt upload budget exceeded")
            identifier = str(uuid4())
            rows.create(
                business_id=identifier,
                workspace_id=workspace_id,
                attempt_id=attempt_id,
                sha256=data["sha256"],
                size_bytes=data["sizeBytes"],
                metadata_json=metadata,
                complete=False,
                has_expired_at=False,
                created_by=state.actor,
                updated_by=state.actor,
            )
        return Response(
            {
                "artifactId": identifier,
                "uploadUrl": f"{state.public_url}/api/v1/runtime/attempts/{attempt_id}/artifact-uploads/{identifier}",
                "method": "PUT",
                "expiresAt": stamp(scope.attempt.lease_expires_at),
            },
            status=201,
        )


@dataclass(frozen=True)
class _StagedUpload:
    """冻结首次授权事务看到的上传前缀、完成状态和物理存储身份，跨存储调用后据此发现并发写入及实例变化。"""

    prefix: bytes
    complete: bool
    store: ArtifactStore | None
    backend: str
    incarnation: str | None


def _require_upload(alias: str, scope: AttemptAuthority, identifier: str) -> AttemptUploadRow:
    """用已授权尝试及工作区定位登记的上传标识，只允许在保留期内继续上传，避免跨尝试读取或重放其他证据。"""
    upload = (
        AttemptUploadRow.objects.using(alias)
        .filter(
            workspace_id=scope.workspace.business_id,
            attempt_id=scope.attempt.business_id,
            business_id=identifier,
        )
        .first()
    )
    if upload is None:
        raise Problem(404, "UPLOAD_NOT_FOUND", "Upload not assigned to Attempt")
    if upload.has_expired_at:
        raise Problem(410, "ARTIFACT_EXPIRED", "Evidence retention has expired")
    return upload


def _verify_chunk(content: bytes, declared: AttemptUploadRow) -> None:
    """将完整缓冲区与首次声明的长度和摘要比对，内容不一致时统一返回上传冲突，避免正文进入错误响应。"""
    try:
        verify(content, declared.sha256, declared.size_bytes)
    except ValueError:
        raise Problem(
            409, "UPLOAD_HASH_MISMATCH", "Uploaded bytes do not match declared hash"
        ) from None


def _protected_manifest(
    content: bytes, offset: int, upload: AttemptUploadRow, scope: AttemptAuthority
) -> None:
    """受保护测试只允许一次提交规范化完成清单，清单绑定原尝试及作业摘要，并必须声明空证据和空必需证据。"""
    try:
        manifest = json.loads(content) if len(content) <= 65536 else None
    except (ValueError, RecursionError):
        manifest = None
    if (
        offset != 0
        or len(content) != upload.size_bytes
        or upload.metadata_json["kind"] != "MANIFEST"
        or upload.metadata_json["filename"] != "completion.json"
        or not isinstance(manifest, dict)
        or validate_schema("CompletionManifestV1", manifest)
        or content != canonical_bytes(manifest)
        or manifest["kind"] != "TEST"
        or manifest["attemptId"] != scope.attempt.business_id
        or manifest["jobManifestSha256"] != scope.attempt.manifest_hash
        or manifest["evidence"]
        or manifest["requiredEvidence"]
    ):
        raise Problem(409, "DATASET_EVIDENCE_FORBIDDEN", "Protected manifest required")


class WriteUpload(NativeMachineAPIView):
    """验证偏移与摘要。存储外部字节后重核租约和实例围栏，再提交发布记录。"""

    configuration: Settings | None = None
    body_limit = CHUNK_BYTES

    def put(self, request: Request, attempt_id: str, upload_id: str) -> Response:
        """验证二进制请求、连续偏移及当前租约，外部内容存储完成后重新验证授权和原上传状态，再发布本次写入。"""
        settings = self.configuration
        assert settings is not None
        if request.headers.get("Content-Type") != "application/octet-stream":
            raise Problem(415, "BINARY_REQUIRED", "Binary upload required")
        raw_offset = request.query_params.get("offset", "").strip()
        if not raw_offset.isascii() or not raw_offset.isdecimal() or len(raw_offset) > 10:
            raise Problem(400, "INVALID_OFFSET", "Nonnegative bounded offset required")
        offset = int(raw_offset)
        content: bytes = request.body
        proof = native_attempt_header_proof(request)
        state = native_state(request)
        alias = state.alias
        scope = require_native_attempt(request, attempt_id, proof)
        upload = _require_upload(alias, scope, upload_id)
        if _protected(alias, scope):
            _protected_manifest(content, offset, upload, scope)
        if len(content) > CHUNK_BYTES or offset + len(content) > upload.size_bytes:
            raise Problem(413, "UPLOAD_LIMIT", "Chunk exceeds upload bounds")
        staged = self.stage(alias, settings, state.actor, upload, offset, content)
        payload = Response()

        def commit(external: bytes | None) -> dict[str, Any]:
            try:
                with transaction.atomic(using=alias):
                    lock_native_installation(alias)
                    current = require_native_attempt(request, attempt_id, proof)
                    row = _require_upload(alias, current, upload_id)
                    if row.content != staged.prefix or row.complete != staged.complete:
                        raise Problem(
                            409, "UPLOAD_CONFLICT", "Upload changed during storage staging"
                        )
                    return self.save(alias, state.actor, row, staged, offset, content, external)
            finally:
                connections[alias].close()

        async def write() -> None:
            external = None
            if staged.store is not None:
                if staged.complete:
                    external = await staged.store.read(
                        upload.workspace_id, upload.sha256, upload.size_bytes, staged.incarnation
                    )
                elif offset == len(staged.prefix) and offset + len(content) == upload.size_bytes:
                    try:
                        await staged.store.put(
                            upload.workspace_id,
                            upload.sha256,
                            staged.prefix + content,
                            staged.incarnation,
                        )
                    except ValueError:
                        raise Problem(
                            409, "UPLOAD_CONFLICT", "Artifact publication is unavailable"
                        ) from None
            payload.data = await sync_to_async(commit)(external)

        state.after_commit = write
        return payload

    @staticmethod
    def stage(
        alias: str,
        settings: Settings,
        actor: str,
        upload: AttemptUploadRow,
        offset: int,
        content: bytes,
    ) -> _StagedUpload:
        """选择现有或配置要求的物理存储，最终分片的摘要核验通过后登记待发布实例，为跨事务存储调用建立身份围栏。"""
        artifacts = ArtifactRow.objects.using(alias).filter(
            workspace_id=upload.workspace_id, sha256=upload.sha256
        )
        artifact = artifacts.defer("content").first()
        if upload.complete:
            if artifact is None:
                raise Problem(409, "INVALID_ARTIFACT", "Completed artifact is missing")
            if artifact.has_expired_at:
                raise Problem(410, "ARTIFACT_EXPIRED", "Evidence retention has expired")
        raw = upload.metadata_json["kind"] in RAW_KINDS
        active = artifact is not None and not artifact.has_expired_at
        backend: str = settings.artifact_backend if raw else "INLINE"
        if artifact is not None and active and (raw or upload.complete):
            backend = artifact.storage_backend
        store = native_artifact_store(alias, settings, backend, bind_actor=actor)
        incarnation = (
            artifact.storage_incarnation
            if artifact and active and artifact.has_storage_incarnation
            else None
        )
        if (
            not upload.complete
            and store is not None
            and offset == len(upload.content)
            and offset + len(content) == upload.size_bytes
        ):
            _verify_chunk(upload.content + content, upload)
            if not active:
                incarnation = str(uuid4())
                artifacts.update_or_create(
                    workspace_id=upload.workspace_id,
                    sha256=upload.sha256,
                    defaults={
                        "storage_backend": backend,
                        "storage_incarnation": incarnation,
                        "has_storage_incarnation": True,
                        "content": b"",
                        "has_content": False,
                        "has_expired_at": False,
                        "has_deleted_at": False,
                        "expired_at": ABSENT_TIME,
                        "deleted_at": ABSENT_TIME,
                        "updated_by": actor,
                    },
                    create_defaults={
                        "storage_backend": backend,
                        "storage_incarnation": incarnation,
                        "has_storage_incarnation": True,
                        "content": b"",
                        "has_content": False,
                        "created_at": database_utc(alias),
                        "size_bytes": upload.size_bytes,
                        "media_type": upload.metadata_json["contentType"],
                        "created_by": actor,
                        "updated_by": actor,
                    },
                )
            if incarnation is not None:
                publication, _ = ArtifactPublicationRow.objects.using(alias).get_or_create(
                    workspace_id=upload.workspace_id,
                    business_id=incarnation,
                    defaults={
                        "upload_id": upload.business_id,
                        "has_upload_id": True,
                        "sha256": upload.sha256,
                        "storage_backend": backend,
                        "state": "PENDING",
                        "created_by": actor,
                        "updated_by": actor,
                    },
                )
                if publication.state == "RETIRED":
                    raise Problem(409, "UPLOAD_CONFLICT", "Artifact publication was retired")
        return _StagedUpload(upload.content, upload.complete, store, backend, incarnation)

    @staticmethod
    def save(
        alias: str,
        actor: str,
        upload: AttemptUploadRow,
        staged: _StagedUpload,
        offset: int,
        content: bytes,
        external: bytes | None,
    ) -> dict[str, Any]:
        """在最终授权事务内核对分片重放与连续偏移，累计至声明字节数时验证整件摘要，并提交内容及上传完成记录。"""
        retained = upload.content
        if upload.complete:
            retained = (
                external
                if external is not None
                else read_native_artifact(alias, upload.workspace_id, upload.sha256).content
            )
        if upload.complete or offset < len(retained):
            if retained[offset : offset + len(content)] != content:
                raise Problem(409, "UPLOAD_CONFLICT", "Replayed chunk differs")
        elif offset != len(retained):
            raise Problem(409, "UPLOAD_OFFSET", "Upload offset is not contiguous")
        else:
            retained += content
            if len(retained) == upload.size_bytes:
                _verify_chunk(retained, upload)
                if staged.store is None:
                    store_native_artifact(
                        alias,
                        upload.workspace_id,
                        retained,
                        actor,
                        upload.metadata_json["contentType"],
                    )
                else:
                    WriteUpload.commit_publication(alias, actor, upload, staged)
                upload.complete, upload.content = True, b""
            else:
                upload.content = retained
            upload.updated_by = actor
            upload.save(update_fields=["content", "complete", "updated_by"])
        return {
            "artifactId": upload.business_id,
            "receivedBytes": len(retained),
            "complete": upload.complete,
        }

    @staticmethod
    def commit_publication(
        alias: str, actor: str, upload: AttemptUploadRow, staged: _StagedUpload
    ) -> None:
        """确认外部内容对应的制品仍处于原工作区、摘要和存储实例，发布未被清理撤销后才把其状态更新为已提交。"""
        artifacts = ArtifactRow.objects.using(alias).filter(
            workspace_id=upload.workspace_id,
            sha256=upload.sha256,
            has_expired_at=False,
            storage_backend=staged.backend,
            storage_incarnation=staged.incarnation or "",
            has_storage_incarnation=staged.incarnation is not None,
        )
        publications = ArtifactPublicationRow.objects.using(alias).filter(
            workspace_id=upload.workspace_id,
            business_id=staged.incarnation,
        )
        if not artifacts.exists() or publications.filter(state="RETIRED").exists():
            raise Problem(409, "UPLOAD_CONFLICT", "Artifact incarnation changed during staging")
        publications.update(state="COMMITTED", updated_by=actor)


def runtime_upload_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """为 Runtime 客户端登记证据声明与分片写入视图，两条路由都从尝试租约校验机器身份和允许的上传范围。"""
    return {
        ("upload-create", "POST"): CreateUpload.as_view(),
        ("upload-chunk", "PUT"): WriteUpload.as_view(configuration=settings),
    }
