"""Read current workspace job diagnostics and validation receipts.

REST and MCP use the same real job and compilation source.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from srv.core.problem import Problem
from srv.execution.services.compilation_provenance import validation_origin_matches
from srv.resources.services.resource import job_detail_dto

if TYPE_CHECKING:
    from srv.execution.models import JobRow
    from srv.resources.models import ResourceVersionRow, ValidationReceiptRow


def get_workspace_job(alias: str, workspace_id: str, job_id: str) -> JobRow:
    """Read the business record by job ID in the caller-verified workspace.

    This avoids cross-space reads of state or compilation source.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.models import JobRow

    row = JobRow.objects.using(alias).filter(workspace_id=workspace_id, business_id=job_id).first()
    if row is None:
        raise Problem(404, "JOB_NOT_FOUND", "Job not found")
    return row


def job_details(alias: str, job: JobRow) -> dict[str, Any]:
    """Extract facts from the current attempt of the same space and job.

    Project error codes, wait reasons, and diagnostics from the persisted source.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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
    """Retrieve the receipt by real workspace and job.

    Check the result and compilation source, then provide the persisted ID and digest to the caller.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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


def find_validation_receipt(alias: str, job: JobRow) -> ValidationReceiptRow | None:
    """Read the validated receipt when it is already available for this job."""
    try:
        return get_validation_receipt(alias, job)
    except Problem as problem:
        if problem.code != "VALIDATION_RECEIPT_UNAVAILABLE":
            raise
        return None


def published_validation_receipt(
    alias: str, version: ResourceVersionRow
) -> tuple[JobRow, ValidationReceiptRow]:
    """Recheck only the source relations among published version, immutable validation receipt, and completed job.

    The preview stage need not read the compilation artifact body.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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
