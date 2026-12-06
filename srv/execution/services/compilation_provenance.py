"""Compilation receipt provenance consists of the job's final state and identity association.

Reads and publishing share the same gate, preventing device and server sources from substituting for
each other.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import uuid4


if TYPE_CHECKING:
    from srv.execution.models import JobRow
    from srv.resources.models import ValidationReceiptRow


def validation_receipt_fields(
    job: JobRow, snapshot: dict[str, Any], bundle_hash: str
) -> dict[str, Any]:
    """Bind a managed compiler receipt to the same workspace, resource revision, and frozen input."""
    target = snapshot["validationTarget"]
    return {
        "business_id": str(uuid4()),
        "workspace_id": job.workspace_id,
        "resource_id": target["resourceId"],
        "job_id": job.business_id,
        "revision": target["revision"],
        "source_hash": snapshot["sourceHash"],
        "engine_version": snapshot["engineVersion"],
        "compiled_bundle_sha256": bundle_hash,
    }


def validation_business_id(row: JobRow | ValidationReceiptRow) -> str:
    """Both current data mappings use business keys for public job and receipt IDs."""
    identifier = row.business_id
    if not isinstance(identifier, str):
        raise ValueError("Missing validation business identifier")
    return identifier


def validation_origin_matches(job: JobRow, receipt: ValidationReceiptRow) -> bool:
    """Check the completion receipt by workspace, resource, and job.

    Mutually exclusive fields distinguish the server compilation ID from the historical device attempt
    ID.
    """
    if (
        job.kind != "VALIDATE"
        or job.state != "FINISHED"
        or receipt.compiler_trust != "MANAGED"
        or job.server_compile_expires_at is not None
    ):
        return False
    if (job.workspace_id, validation_business_id(job), job.subject_id) != (
        receipt.workspace_id,
        receipt.job_id,
        receipt.resource_id,
    ):
        return False
    # A server receipt may reference only the compilation ID the job last completed; while a lease
    # is still valid or a device still holds the job, publish proof cannot be provided.
    if receipt.server_compilation_id is not None:
        return (
            job.outcome == "PASSED"
            and job.server_compilation_id == receipt.server_compilation_id
            and job.active_attempt_id is None
            and receipt.runtime_id is None
            and receipt.attempt_id is None
        )
    # The logical-reference guard checks the old receipt's device and attempt ownership; here we
    # check consistency between the device ID and the job's active attempt.
    return (
        job.outcome in (None, "PASSED")
        and job.server_compilation_id is None
        and receipt.runtime_id is not None
        and receipt.attempt_id is not None
        and job.active_attempt_id == receipt.attempt_id
    )


def compilation_identity_fields(
    receipt: ValidationReceiptRow,
) -> dict[str, Any]:
    """Expose the set of IDs for the actual compilation source.

    Old device receipts keep their original fields for reading existing archives and published
    version provenance records.
    """
    if receipt.server_compilation_id is not None:
        return {"serverCompilationId": receipt.server_compilation_id}
    return {"runtimeId": receipt.runtime_id, "attemptId": receipt.attempt_id}
