"""PublishService 在校验回执与草稿修订一致后发布不可变资源版本，并更新 latest_version_id，失败不留半发布状态。继承
ResourceService 的授权与修订检查；发布必须 MANAGED

回执且源哈希匹配。receipt_dto 导出回执稳定字段供 API 展示。
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any
from sqlalchemy import func, select
from ..auth.authorization import Permission, WorkspaceScope
from ..contracts import canonical_bytes, validate_schema
from ..db import (
    Job,
    Resource,
    ResourceDraft,
    ResourceVersion,
    ResourceDependency,
    ValidationReceipt,
)
from ..repositories.resource import InlineArtifact, ResourceRepository
from ..service import Problem, audit, now, stamp
from .compilation_provenance import (
    compilation_identity_fields,
    validation_business_id,
    validation_origin_matches,
)
from .resource import ResourceService, document_hash, version_dto, asset_references

if TYPE_CHECKING:
    from ..control_orm import JobRow, ValidationReceiptRow


def receipt_dto(row: ValidationReceipt | ValidationReceiptRow) -> dict[str, Any]:
    """将 ValidationReceipt 转为 API DTO，包含引擎、源哈希与编译产物摘要等字段。
    receipt_dto 属于发布/围栏相关逻辑：未满足设备、租约或引擎清单条件时不得把排队当成已验证发布。
    """
    return {
        "id": validation_business_id(row),
        "workspaceId": row.workspace_id,
        "resourceId": row.resource_id,
        "jobId": row.job_id,
        "revision": row.revision,
        "sourceHash": row.source_hash,
        "engineVersion": row.engine_version,
        "compiledBundleSha256": row.compiled_bundle_sha256,
        "validatedAt": stamp(row.validated_at),
        "compilerTrust": row.compiler_trust,
        **compilation_identity_fields(row),
    }


async def validation_receipt(repo: ResourceRepository, job: Job) -> ValidationReceipt:
    """根据工作区和作业标识读取回执，并核对实际完成的受管验证来源，供状态查询与发布预览共享。"""
    receipt = await repo.session.scalar(
        select(ValidationReceipt).where(
            ValidationReceipt.workspace_id == job.workspace_id,
            ValidationReceipt.job_id == job.id,
        )
    )
    if receipt is None or not validation_origin_matches(job, receipt):
        raise Problem(
            409, "VALIDATION_RECEIPT_UNAVAILABLE", "No successful validation receipt is available"
        )
    return receipt


def invalid_publication_provenance() -> Problem:
    """统一回执所引用编译信息缺失或不一致的外部反馈。"""
    return Problem(
        409,
        "INVALID_RECEIPT",
        "Validation provenance or compiled bytes are missing or inconsistent",
    )


async def verify_publication_provenance(
    job: Job | JobRow,
    receipt: ValidationReceipt | ValidationReceiptRow,
    snapshot: dict[str, Any],
    read_artifact: Callable[[str], Awaitable[InlineArtifact]],
) -> None:
    """用同一条规则核对快照、清单、回执、入口及实际字节。"""
    try:
        if not validation_origin_matches(job, receipt):
            raise ValueError("Invalid validation job")
        retained = await read_artifact(job.snapshot_hash)
        if retained.content != canonical_bytes(snapshot):
            raise ValueError("Snapshot changed")
        manifest = json.loads((await read_artifact(job.manifest_hash)).content)
        expected = {
            "schemaVersion": "1.0",
            "workspaceId": receipt.workspace_id,
            "jobId": validation_business_id(job),
            "snapshotSha256": job.snapshot_hash,
            "engineVersion": snapshot["engineVersion"],
            "kind": "VALIDATE",
            "resourceId": receipt.resource_id,
            "revision": receipt.revision,
            "sourceHash": snapshot["sourceHash"],
        }
        if job.required_capabilities.get("connectedDatasets"):
            from .connected_datasets import checksum, project_source

            expected["snapshotSha256"] = checksum(project_source(snapshot))
        if manifest != expected:
            raise ValueError("Manifest changed")
        bundle = json.loads((await read_artifact(receipt.compiled_bundle_sha256)).content)
        if (
            validate_schema("CompiledAssetBundle", bundle)
            or bundle["sourceHash"] != snapshot["sourceHash"]
            or bundle["engineVersion"] != snapshot["engineVersion"]
        ):
            raise ValueError("Compiled descriptor mismatch")
        entries = bundle["entrypoints"]
        if sorted(e["caseVersionId"] for e in entries) != sorted(snapshot["entryCaseVersionIds"]):
            raise ValueError("Entrypoint selection mismatch")
        if bool(bundle.get("validationOnly")) != (not snapshot["entryCaseVersionIds"]):
            raise ValueError("Validation-only boundary mismatch")
        files = {f["path"]: f for f in bundle["files"]}
        if len(files) != len(bundle["files"]) or any(e["path"] not in files for e in entries):
            raise ValueError("Ambiguous or missing file")
        for file in files.values():
            artifact = await read_artifact(file["sha256"])
            if artifact.size_bytes != file["sizeBytes"]:
                raise ValueError("Compiled file size mismatch")
    except (ValueError, TypeError, KeyError, Problem):
        raise invalid_publication_provenance() from None


class PublishService(ResourceService):
    """在回执门禁通过后冻结草稿为 ResourceVersion，并维护依赖边与最新指针。
    。PublishService 属于发布/围栏相关逻辑：未满足设备、

    租约或引擎清单条件时不得把排队当成已验证发布。
    """

    async def check_publication(
        self, scope: WorkspaceScope, resource_id: str, draft_revision: int, receipt_id: str
    ) -> tuple[Resource, ResourceDraft, ValidationReceipt, dict[str, Any]]:
        """预览和提交同样要求回执匹配当前草稿修订、冻结源和引擎，并检查受管验证保存的编译文件完整性。"""
        resource = await self.editable(scope, resource_id, Permission.PUBLISH)
        repo = ResourceRepository(self.session, scope)
        draft = await repo.draft(resource_id)
        self.require_revision(draft, draft_revision)
        receipt = await repo.receipt(receipt_id)
        if (
            receipt is None
            or receipt.resource_id != resource_id
            or receipt.revision != draft_revision
        ):
            raise Problem(409, "INVALID_RECEIPT", "Receipt does not match this draft")
        snapshot = await self.snapshot(scope, resource, draft)
        if (
            receipt.source_hash != snapshot["sourceHash"]
            or receipt.engine_version != snapshot["engineVersion"]
        ):
            raise Problem(409, "INVALID_RECEIPT", "Receipt source or engine does not match")
        try:
            job = await repo.job(receipt.job_id)
        except Problem:
            raise invalid_publication_provenance() from None
        await verify_publication_provenance(job, receipt, snapshot, repo.artifact)
        return resource, draft, receipt, snapshot

    async def publish(
        self, scope: WorkspaceScope, resource_id: str, draft_revision: int, receipt_id: str
    ) -> dict[str, Any]:
        """验证发布回执后写入不可变版本和资源最新指针，重放已有修订时须与已发布编译结果及源一致。"""
        resource, draft, receipt, snapshot = await self.check_publication(
            scope, resource_id, draft_revision, receipt_id
        )
        repo = ResourceRepository(self.session, scope)
        existing = (
            await self.session.execute(
                select(ResourceVersion).where(
                    ResourceVersion.workspace_id == scope.workspace_id,
                    ResourceVersion.resource_id == resource_id,
                    ResourceVersion.draft_revision == draft_revision,
                )
            )
        ).scalar_one_or_none()
        if existing:
            published_receipt = await repo.receipt(existing.receipt_id)
            if (
                published_receipt is None
                or published_receipt.compiled_bundle_sha256 != receipt.compiled_bundle_sha256
            ):
                raise Problem(
                    409,
                    "REPRODUCIBILITY_CONFLICT",
                    "This immutable revision already binds different compiled artifacts",
                )
            if (
                existing.source_hash != snapshot["sourceHash"]
                or existing.engine_version != snapshot["engineVersion"]
                or existing.sha256 != document_hash(draft.document_json)
            ):
                raise Problem(
                    409,
                    "REVISION_ALREADY_PUBLISHED",
                    "This revision was published with a different source or engine; save a new revision",
                )
            return version_dto(existing)
        number = (
            await self.session.execute(
                select(func.max(ResourceVersion.version_no)).where(
                    ResourceVersion.workspace_id == scope.workspace_id,
                    ResourceVersion.resource_id == resource_id,
                )
            )
        ).scalar_one() or 0
        version = ResourceVersion(
            id=snapshot["validationTarget"]["versionId"],
            resource_id=resource_id,
            workspace_id=scope.workspace_id,
            kind=resource.kind,
            version_no=number + 1,
            draft_revision=draft_revision,
            document_json=draft.document_json,
            sha256=document_hash(draft.document_json),
            source_hash=snapshot["sourceHash"],
            engine_version=snapshot["engineVersion"],
            receipt_id=receipt.id,
            published_by=self.user.id,
            published_at=now(),
        )
        self.session.add(version)
        await self.session.flush()
        for dep, _ in asset_references(draft.document_json):
            self.session.add(
                ResourceDependency(
                    workspace_id=scope.workspace_id,
                    version_id=version.id,
                    dependency_version_id=dep,
                )
            )
        resource.latest_version_id, resource.status = version.id, "PUBLISHED"
        audit(
            self.session,
            "resource.published",
            self.user.id,
            version.id,
            workspace_id=scope.workspace_id,
        )
        await self.record_draft_form(draft, "resource.published")
        return version_dto(version)
