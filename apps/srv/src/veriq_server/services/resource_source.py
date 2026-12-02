"""已发布编译源码读取核对回执、VALIDATE Job 与 CompiledAssetBundle 后仅暴露白名单 TS
路径。回执须匹配修订/源哈希/引擎/MANAGED；size 不一致拒绝，防清单漂移。
"""

import json
import re
from typing import Any

from sqlalchemy import select

from ..db import Job, ValidationReceipt
from ..contracts import asset_source_hash, validate_schema
from .compilation_provenance import validation_origin_filter, validation_origin_matches
from .connected_datasets import project_source, checksum
from ..repositories.resource import ResourceRepository
from ..service import Problem

_SOURCE_PATH = re.compile(r"(?:validation\.ts|source/context\.ts|cases/[0-9a-fA-F-]{36}\.test\.ts)")


def compilation_descriptor(
    descriptor: bytes,
    descriptor_hash: str,
    source_hash: str,
    engine_version: str,
    *,
    frozen: dict[str, Any],
    connected: dict[str, Any] | None,
) -> dict[str, Any]:
    """验证发布文件描述符并投影许可的源码路径。"""
    try:
        bundle = json.loads(descriptor)
    except (ValueError, UnicodeDecodeError):
        raise Problem(409, "INVALID_ARTIFACT", "Compiled descriptor is invalid") from None
    if (
        validate_schema("CompiledAssetBundle", bundle)
        or bundle["sourceHash"] != source_hash
        or bundle["engineVersion"] != engine_version
    ):
        raise Problem(409, "INVALID_ARTIFACT", "Compiled descriptor is inconsistent")
    files = bundle["files"]
    if connected is not None and (
        asset_source_hash(frozen) != source_hash
        or not any(
            file["path"] == "source/asset-snapshot.json" and file["sha256"] == checksum(connected)
            for file in files
        )
    ):
        raise Problem(409, "INVALID_ARTIFACT", "Retained connected source differs")
    if len({file["path"] for file in files}) != len(files):
        raise Problem(409, "INVALID_ARTIFACT", "Compiled descriptor has duplicate paths")
    return {
        "descriptorSha256": descriptor_hash,
        "files": [file for file in files if _SOURCE_PATH.fullmatch(file["path"])],
    }


def generated_member(metadata: dict[str, Any], path: str) -> dict[str, Any]:
    """仅从已验证的公开文件清单选择精确路径。"""
    for member in metadata["files"]:
        if member["path"] == path:
            return dict(member)
    raise Problem(404, "SOURCE_NOT_FOUND", "Generated TypeScript file not found")


async def compiled_source(
    repo: ResourceRepository, resource_id: str, version_id: str, path: str | None
) -> tuple[dict[str, Any], bytes | None]:
    """在当前工作区校验发布溯源，返回元数据以及可选的生成 TypeScript 文件字节。"""
    await repo.resource(resource_id)
    version = await repo.version(version_id)
    if version.resource_id != resource_id:
        raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
    receipt = await repo.receipt(version.receipt_id)
    if (
        receipt is None
        or receipt.resource_id != resource_id
        or receipt.revision != version.draft_revision
        or receipt.source_hash != version.source_hash
        or receipt.engine_version != version.engine_version
    ):
        raise Problem(409, "INVALID_RECEIPT", "Published compilation provenance is unavailable")
    job = await repo.job(receipt.job_id)
    if not validation_origin_matches(job, receipt):
        raise Problem(409, "INVALID_RECEIPT", "Published compilation provenance is unavailable")
    frozen = json.loads((await repo.artifact(job.snapshot_hash)).content)
    retained = (
        {k: v for k, v in frozen.items() if k != "validationTarget"}
        if frozen["entryCaseVersionIds"]
        else frozen
    )
    expected = project_source(retained)
    if expected is not retained and not job.required_capabilities.get("connectedDatasets"):
        # 按原任务和快照查找联网重验证，保留发布版本原回执。
        migrated = (
            await repo.session.execute(
                select(ValidationReceipt)
                .join(Job, Job.id == ValidationReceipt.job_id)
                .where(
                    Job.workspace_id == repo.scope.workspace_id,
                    Job.required_capabilities["publishedValidationJobId"].as_string() == job.id,
                    Job.required_capabilities["connectedDatasets"].as_string() == "2.0",
                    Job.snapshot_hash == job.snapshot_hash,
                    Job.outcome == "PASSED",
                    validation_origin_filter(),
                    ValidationReceipt.source_hash == version.source_hash,
                    ValidationReceipt.engine_version == version.engine_version,
                    ValidationReceipt.resource_id == resource_id,
                    ValidationReceipt.revision == version.draft_revision,
                )
                .order_by(ValidationReceipt.id)
                .limit(1)
            )
        ).scalar_one_or_none()
        if not migrated:
            raise Problem(
                409,
                "CONNECTED_REVALIDATION_REQUIRED",
                "Published source requires connected validation",
            )
        receipt = migrated
    descriptor = await repo.artifact(receipt.compiled_bundle_sha256)
    metadata = compilation_descriptor(
        descriptor.content,
        receipt.compiled_bundle_sha256,
        version.source_hash,
        version.engine_version,
        frozen=frozen,
        connected=expected if expected is not retained else None,
    )
    if path is None:
        return metadata, None
    member = generated_member(metadata, path)
    artifact = await repo.artifact(member["sha256"])
    if artifact.size_bytes != member["sizeBytes"]:
        raise Problem(409, "INVALID_ARTIFACT", "Compiled source length is inconsistent")
    return metadata, artifact.content
