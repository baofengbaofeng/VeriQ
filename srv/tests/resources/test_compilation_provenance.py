"""Validation-receipt tests compare the real DTO projection with the interface contract.

Verify that both origins can prove only their bound completed job, preventing mixed device and
server identities.
"""

from datetime import UTC, datetime
from uuid import uuid4

import pytest
from jsonschema import ValidationError

from srv.execution.models import JobRow
from srv.resources.models import ValidationReceiptRow
from srv.execution.services.compilation_provenance import validation_origin_matches
from srv.resources.services.publish import receipt_dto
from srv.core.validation import validate_api


def test_server_receipt_exposes_only_server_compilation_identity() -> None:
    """A server deployment can submit a successful receipt without a registered execution device.

    The API must still carry the actual origin identifier and reject mixing in old device fields.
    """
    compilation_id = str(uuid4())
    row = ValidationReceiptRow(
        business_id=str(uuid4()),
        workspace_id=str(uuid4()),
        resource_id=str(uuid4()),
        job_id=str(uuid4()),
        revision=1,
        source_hash="a" * 64,
        engine_version="0.1.0",
        compiled_bundle_sha256="b" * 64,
        validated_at=datetime.now(UTC).replace(tzinfo=None),
        has_runtime_id=False,
        has_attempt_id=False,
        server_compilation_id_value=compilation_id,
        has_server_compilation_id=True,
        compiler_trust="MANAGED",
    )
    dto = receipt_dto(row)
    assert dto["serverCompilationId"] == compilation_id
    assert "runtimeId" not in dto and "attemptId" not in dto
    validate_api("ValidationReceiptDTO", dto)
    with pytest.raises(ValidationError):
        validate_api(
            "ValidationReceiptDTO", dict(dto, runtimeId=str(uuid4()), attemptId=str(uuid4()))
        )


@pytest.mark.parametrize("server_source", [False, True])
def test_compiler_origin_binds_completed_job_and_rejects_mixed_sources(server_source: bool) -> None:
    """Both compilation origins must wait for the corresponding job to finish successfully.

    Lease re-claim, cross-space copying, and cross-filled fields cannot reuse an old receipt.
    """
    job = JobRow(
        business_id=str(uuid4()),
        workspace_id=str(uuid4()),
        subject_id=str(uuid4()),
        kind="VALIDATE",
        state="FINISHED",
        outcome_value="PASSED",
        has_outcome=True,
        server_compilation_id_value=str(uuid4()) if server_source else "",
        has_server_compilation_id=server_source,
        active_attempt_id_value="" if server_source else str(uuid4()),
        has_active_attempt_id=not server_source,
    )
    receipt = ValidationReceiptRow(
        job_id=job.business_id,
        workspace_id=job.workspace_id,
        resource_id=job.subject_id,
        compiler_trust="MANAGED",
        runtime_id_value="" if server_source else str(uuid4()),
        has_runtime_id=not server_source,
        attempt_id_value=job.active_attempt_id_value,
        has_attempt_id=job.has_active_attempt_id,
        server_compilation_id_value=job.server_compilation_id_value,
        has_server_compilation_id=job.has_server_compilation_id,
    )
    assert validation_origin_matches(job, receipt)
    job.state = "RUNNING"
    assert not validation_origin_matches(job, receipt)
    job.state = "FINISHED"
    job.outcome_value = "ERROR"
    assert not validation_origin_matches(job, receipt)
    job.outcome_value = "PASSED"
    job.workspace_id = str(uuid4())
    assert not validation_origin_matches(job, receipt)
    job.workspace_id = receipt.workspace_id
    if server_source:
        receipt.runtime_id_value = str(uuid4())
        receipt.has_runtime_id = True
        assert not validation_origin_matches(job, receipt)
        receipt.has_runtime_id = False
        job.server_compilation_id_value = str(uuid4())
    else:
        job.active_attempt_id_value = str(uuid4())
    assert not validation_origin_matches(job, receipt)
