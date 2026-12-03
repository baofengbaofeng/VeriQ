"""使用具备现行工作区读取权的员工访问校验状态，只读取与真实作业匹配的有界清单。"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from django.db.models import Func, IntegerField

from srv.core.contracts import validate_schema
from srv.core.problem import Problem
from srv.resources.services.resource import SnapshotTarget, document_hash
from srv.resources.services.resource_queries import get_workspace_draft, get_workspace_resource
from srv.resources.services.validation_orm import freeze_validation_draft
from srv.resources.services.validation_queries_orm import get_validation_receipt, get_workspace_job

if TYPE_CHECKING:
    from srv.accounts.models import EmployeeRow
    from srv.config.settings import Settings
    from srv.execution.models import JobRow
    from srv.workspaces.models import WorkspaceRow


def job_validation_progress(alias: str, job: JobRow) -> dict[str, Any]:
    """以原不可变清单恢复校验修订及摘要，核对真实受管回执后再附带公开回执标识。"""
    from srv.agent.services.agent_resource_lifecycle import _unavailable
    from srv.reports.artifact_orm import read_native_artifact
    from srv.reports.models import ArtifactRow

    if job.kind != "VALIDATE":
        raise Problem(404, "JOB_NOT_FOUND", "Validation job not found")
    record = ArtifactRow.objects.using(alias).filter(
        workspace_id=job.workspace_id, sha256=job.manifest_hash
    )
    size = (
        record.annotate(
            actual_bytes=Func("content", function="OCTET_LENGTH", output_field=IntegerField())
        )
        .values_list("actual_bytes", flat=True)
        .first()
    )
    if size is None or size > 4096:
        raise _unavailable()
    content = read_native_artifact(alias, job.workspace_id, job.manifest_hash).content
    try:
        manifest = json.loads(content)
    except (ValueError, RecursionError):
        raise _unavailable() from None
    if validate_schema("ValidateJobManifestV1", manifest) or (
        manifest["workspaceId"],
        manifest["jobId"],
        manifest["resourceId"],
    ) != (job.workspace_id, job.business_id, job.subject_id):
        raise _unavailable()
    result = {
        "validationJobId": job.business_id,
        "resourceId": job.subject_id,
        "revision": manifest["revision"],
        "sourceHash": manifest["sourceHash"],
        "state": job.state,
    }
    if job.outcome:
        result["outcome"] = job.outcome
    try:
        receipt = get_validation_receipt(alias, job)
    except Problem as problem:
        if problem.code != "VALIDATION_RECEIPT_UNAVAILABLE":
            raise
    else:
        if (receipt.source_hash, receipt.revision, receipt.engine_version) == (
            manifest["sourceHash"],
            manifest["revision"],
            manifest["engineVersion"],
        ):
            result["validationReceiptId"] = receipt.business_id
    return result


def validation_progress(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    locator: dict[str, Any],
    settings: Settings,
) -> dict[str, Any]:
    """按历史作业编号或当前确切草稿查询状态，同修订重试后的新进度仍对应独立校验作业。"""
    from srv.execution.models import JobRow

    workspace_id = workspace.business_id
    if "validationJobId" in locator:
        job = get_workspace_job(alias, workspace_id, locator["validationJobId"].lower())
    else:
        identifier = locator["resourceId"].lower()
        resource = get_workspace_resource(alias, workspace_id, identifier)
        draft = get_workspace_draft(alias, workspace_id, identifier)
        target = SnapshotTarget(
            workspace_id, identifier, resource.kind, draft.revision, draft.document_json
        )
        snapshot = freeze_validation_draft(alias, settings, employee.business_id, target)
        if draft.revision != locator["revision"]:
            raise Problem(409, "STALE_REVISION", "Draft revision changed; review the current draft")
        key = document_hash(
            {
                "resourceId": identifier,
                "revision": draft.revision,
                "sourceHash": snapshot["sourceHash"],
            }
        )
        current = (
            JobRow.objects.using(alias)
            .filter(workspace_id=workspace_id, has_validation_key=True, validation_key=key)
            .first()
        )
        if current is None:
            raise Problem(404, "JOB_NOT_FOUND", "No validation job exists for this draft")
        job = current
    return job_validation_progress(alias, job)
