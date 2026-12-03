"""读取现行工作区作业诊断和校验回执，REST 与 MCP 使用同一真实作业及编译来源。"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from srv.core.problem import Problem
from srv.execution.services.compilation_provenance import validation_origin_matches
from srv.resources.services.resource import job_detail_dto

if TYPE_CHECKING:
    from srv.execution.models import JobRow
    from srv.resources.models import ResourceVersionRow, ValidationReceiptRow


def get_workspace_job(alias: str, workspace_id: str, job_id: str) -> JobRow:
    """在调用方已经核验的工作区内按作业编号读取业务记录，避免跨空间读取状态或编译来源。"""
    from srv.execution.models import JobRow

    row = JobRow.objects.using(alias).filter(workspace_id=workspace_id, business_id=job_id).first()
    if row is None:
        raise Problem(404, "JOB_NOT_FOUND", "Job not found")
    return row


def job_details(alias: str, job: JobRow) -> dict[str, Any]:
    """从同一空间及作业的当前尝试提取事实，根据持久化来源投影错误码、等待原因和诊断。"""
    from srv.execution.models import AttemptRow

    facts = None
    if job.active_attempt_id:
        facts = (
            AttemptRow.objects.using(alias)
            .filter(
                workspace_id=job.workspace_id,
                job_id=job.business_id,
                business_id=job.active_attempt_id,
            )
            .values_list("facts", flat=True)
            .first()
        )
    return job_detail_dto(job, facts)


def get_validation_receipt(alias: str, job: JobRow) -> ValidationReceiptRow:
    """按真实工作区和作业检索回执，并核对结果与编译来源，再把持久编号和摘要提供给调用方。"""
    from srv.resources.models import ValidationReceiptRow

    receipt = (
        ValidationReceiptRow.objects.using(alias)
        .filter(workspace_id=job.workspace_id, job_id=job.business_id)
        .first()
    )
    if receipt is None or not validation_origin_matches(job, receipt):
        raise Problem(
            409,
            "VALIDATION_RECEIPT_UNAVAILABLE",
            "No successful validation receipt is available",
        )
    return receipt


def published_validation_receipt(
    alias: str, version: ResourceVersionRow
) -> tuple[JobRow, ValidationReceiptRow]:
    """只复核发布版本、不可变校验回执与完成作业的来源关系，预览阶段无需读取编译制品正文。"""
    from srv.resources.models import ValidationReceiptRow

    receipt = (
        ValidationReceiptRow.objects.using(alias)
        .filter(workspace_id=version.workspace_id, business_id=version.receipt_id)
        .first()
    )
    if receipt is None or (receipt.resource_id, receipt.revision, receipt.engine_version) != (
        version.resource_id,
        version.draft_revision,
        version.engine_version,
    ):
        raise Problem(
            409,
            "COMPILED_PROVENANCE_REQUIRED",
            "Published executable requires managed provenance",
        )
    validation = get_workspace_job(alias, version.workspace_id, receipt.job_id)
    if not validation_origin_matches(validation, receipt):
        raise Problem(
            409,
            "COMPILED_PROVENANCE_REQUIRED",
            "Published receipt no longer matches completed validation",
        )
    if receipt.source_hash != version.source_hash:
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Published source identity differs")
    return validation, receipt
