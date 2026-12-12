"""Establish bounded evidence uploads for active attempts and keep upload IDs for repeated declarations."""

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
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeMachineAPIView,
    NativeRequestState,
    native_state,
)
from srv.transport.pagination import argument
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
    """Use the current attempt's frozen compilation snapshot to identify protected datasets.

    An invalid snapshot rejects declaration or evidence writes outright.
    """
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
    """Confirm the current lease has upload rights and limit file count and cumulative size.

    The same declaration replays the original receipt.
    """

    body_limit = CHUNK_BYTES

    def post(self, request: Request, attempt_id: str) -> Response:
        """Read the lease declaration and validate the fence and artifact metadata.

        Identical metadata replays the original upload ID; a new declaration is subject to the
        attempt's file-count and total-byte budget.
        """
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
    """Freeze the upload prefix, completion state, and physical storage identity from the first authorization.

    After cross-storage calls, they reveal concurrent writes and instance changes.
    """

    prefix: bytes
    complete: bool
    store: ArtifactStore | None
    backend: str
    incarnation: str | None


def _require_upload(alias: str, scope: AttemptAuthority, identifier: str) -> AttemptUploadRow:
    """Locate the registered upload ID using the authorized attempt and workspace.

    Uploads continue only within retention, preventing cross-attempt reads or replay of other
    evidence.
    """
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
    """Compare the full buffer with the first-declared length and digest.

    A mismatch uniformly returns an upload conflict, keeping the body out of error responses.
    """
    try:
        verify(content, declared.sha256, declared.size_bytes)
    except ValueError:
        raise Problem(
            409, "UPLOAD_HASH_MISMATCH", "Uploaded bytes do not match declared hash"
        ) from None


def _protected_manifest(
    content: bytes, offset: int, upload: AttemptUploadRow, scope: AttemptAuthority
) -> None:
    """Protected tests allow one submission of a normalized completion manifest.

    The manifest binds the original attempt and job digest and must declare empty evidence and empty
    required evidence.
    """
    try:
        manifest = json.loads(content) if len(content) <= 65536 else None
    except (ValueError, RecursionError):
        manifest = None
    declared = (
        offset == 0
        and len(content) == upload.size_bytes
        and upload.metadata_json["kind"] == "MANIFEST"
        and upload.metadata_json["filename"] == "completion.json"
    )
    if (
        declared
        and isinstance(manifest, dict)
        and not validate_schema("CompletionManifestV1", manifest)
        and content == canonical_bytes(manifest)
    ):
        if (
            manifest["kind"] == "TEST"
            and manifest["attemptId"] == scope.attempt.business_id
            and manifest["jobManifestSha256"] == scope.attempt.manifest_hash
            and not manifest["evidence"]
            and not manifest["requiredEvidence"]
        ):
            return
    raise Problem(409, "DATASET_EVIDENCE_FORBIDDEN", "Protected manifest required")


@dataclass(frozen=True)
class _UploadChunk:
    """Keep the validated request offset and bytes together across both authorization phases."""

    offset: int
    content: bytes

    @classmethod
    def read(cls, request: Request) -> "_UploadChunk":
        """Read a binary request with a bounded nonnegative offset."""
        if request.headers.get("Content-Type") != "application/octet-stream":
            raise Problem(415, "BINARY_REQUIRED", "Binary upload required")
        raw_offset = (argument(DjangoQueryArguments(request.query_params), "offset") or "").strip()
        if not raw_offset.isascii() or not raw_offset.isdecimal() or len(raw_offset) > 10:
            raise Problem(400, "INVALID_OFFSET", "Nonnegative bounded offset required")
        return cls(int(raw_offset), request.body)


class WriteUpload(NativeMachineAPIView):
    """Validate the chunk offset and digest before storing external bytes.

    After storing external bytes, recheck the lease and instance fence before committing the publish
    record.
    """

    configuration: Settings | None = None
    body_limit = CHUNK_BYTES

    def put(self, request: Request, attempt_id: str, upload_id: str) -> Response:
        """Validate the binary request, contiguous offset, and current lease.

        After external content storage, revalidate authorization and the original upload state before
        publishing this write.
        """
        settings = self.configuration
        assert settings is not None
        chunk = _UploadChunk.read(request)
        proof = native_attempt_header_proof(request)
        state = native_state(request)
        alias = state.alias
        scope = require_native_attempt(request, attempt_id, proof)
        upload = _require_upload(alias, scope, upload_id)
        if _protected(alias, scope):
            _protected_manifest(chunk.content, chunk.offset, upload, scope)
        if (
            len(chunk.content) > CHUNK_BYTES
            or chunk.offset + len(chunk.content) > upload.size_bytes
        ):
            raise Problem(413, "UPLOAD_LIMIT", "Chunk exceeds upload bounds")
        staged = self.stage(state, settings, upload, chunk)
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
                    return self.save(state, row, staged, chunk, external)
            finally:
                connections[alias].close()

        async def write() -> None:
            external = None
            if staged.store is not None:
                if staged.complete or (
                    staged.backend == "FILE"
                    and chunk.offset + len(chunk.content) == upload.size_bytes
                ):
                    external = await staged.store.read(
                        upload.workspace_id, upload.sha256, upload.size_bytes, staged.incarnation
                    )
                elif (
                    chunk.offset == len(staged.prefix)
                    and chunk.offset + len(chunk.content) == upload.size_bytes
                ):
                    try:
                        await staged.store.put(
                            upload.workspace_id,
                            upload.sha256,
                            staged.prefix + chunk.content,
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
        state: NativeRequestState,
        settings: Settings,
        upload: AttemptUploadRow,
        chunk: _UploadChunk,
    ) -> _StagedUpload:
        """Choose the existing or configured physical storage.

        After the final shard's digest verifies, register the pending-publish instance, establishing
        an identity fence for cross-transaction storage calls.
        """
        artifacts = ArtifactRow.objects.using(state.alias).filter(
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
        backend: str = settings.attachment_backend if raw else "INLINE"
        if artifact is not None and active and (upload.complete or raw):
            backend = artifact.storage_backend
        store = native_artifact_store(state.alias, settings, backend, bind_actor=state.actor)
        incarnation = (
            artifact.storage_incarnation
            if artifact and active and artifact.has_storage_incarnation
            else None
        )
        if (
            not upload.complete
            and store is not None
            and chunk.offset == len(upload.content)
            and chunk.offset + len(chunk.content) == upload.size_bytes
        ):
            _verify_chunk(upload.content + chunk.content, upload)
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
                        "updated_by": state.actor,
                    },
                    create_defaults={
                        "storage_backend": backend,
                        "storage_incarnation": incarnation,
                        "has_storage_incarnation": True,
                        "content": b"",
                        "has_content": False,
                        "created_at": database_utc(state.alias),
                        "size_bytes": upload.size_bytes,
                        "media_type": upload.metadata_json["contentType"],
                        "created_by": state.actor,
                        "updated_by": state.actor,
                    },
                )
            if incarnation is not None:
                publication, _ = ArtifactPublicationRow.objects.using(state.alias).get_or_create(
                    workspace_id=upload.workspace_id,
                    business_id=incarnation,
                    defaults={
                        "upload_id": upload.business_id,
                        "has_upload_id": True,
                        "sha256": upload.sha256,
                        "storage_backend": backend,
                        "state": "PENDING",
                        "created_by": state.actor,
                        "updated_by": state.actor,
                    },
                )
                if publication.state == "RETIRED":
                    raise Problem(409, "UPLOAD_CONFLICT", "Artifact publication was retired")
        return _StagedUpload(upload.content, upload.complete, store, backend, incarnation)

    @staticmethod
    def save(
        state: NativeRequestState,
        upload: AttemptUploadRow,
        staged: _StagedUpload,
        chunk: _UploadChunk,
        external: bytes | None,
    ) -> dict[str, Any]:
        """Recheck shard replay and contiguous offset in the final authorization transaction.

        On reaching the declared byte count, verify the whole-file digest and commit content and the
        upload completion record.
        """
        retained = upload.content
        if upload.complete:
            retained = (
                external
                if external is not None
                else read_native_artifact(state.alias, upload.workspace_id, upload.sha256).content
            )
        if upload.complete or chunk.offset < len(retained):
            if retained[chunk.offset : chunk.offset + len(chunk.content)] != chunk.content:
                raise Problem(409, "UPLOAD_CONFLICT", "Replayed chunk differs")
        elif chunk.offset != len(retained):
            raise Problem(409, "UPLOAD_OFFSET", "Upload offset is not contiguous")
        else:
            retained += chunk.content
            if len(retained) == upload.size_bytes:
                _verify_chunk(retained, upload)
                if staged.store is None:
                    store_native_artifact(
                        state.alias,
                        upload.workspace_id,
                        retained,
                        state.actor,
                        upload.metadata_json["contentType"],
                    )
                else:
                    WriteUpload.commit_publication(state.alias, state.actor, upload, staged)
                upload.complete, upload.content = True, b""
            else:
                upload.content = retained
            upload.updated_by = state.actor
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
        """Confirm the artifact for external content is still in its original workspace, digest, and storage.

        Its state becomes committed only after the publish was not revoked by cleanup.
        """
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
    """Register evidence declaration and shard-write views for Runtime clients.

    Both routes validate machine identity and allowed upload scope from the attempt lease.
    """
    return {
        ("upload-create", "POST"): CreateUpload.as_view(),
        ("upload-chunk", "PUT"): WriteUpload.as_view(configuration=settings),
    }
