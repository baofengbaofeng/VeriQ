"""PublishService publishes an immutable resource version once the validation receipt matches the draft revision.

It updates latest_version_id and leaves no half-published state. It inherits ResourceService's
authorization and revision checks; publishing requires a MANAGED receipt with a matching source hash.
receipt_dto exports stable receipt fields for API display.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any
from srv.core.contracts import canonical_bytes, validate_schema
from srv.resources.repository import InlineArtifact
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.execution.services.compilation_provenance import (
    compilation_identity_fields,
    validation_business_id,
    validation_origin_matches,
)

if TYPE_CHECKING:
    from srv.execution.models import JobRow
    from srv.resources.models import ValidationReceiptRow


def receipt_dto(row: ValidationReceiptRow) -> dict[str, Any]:
    """Convert a ValidationReceipt into an API DTO.

    It includes the engine, source hash, and compilation artifact digest, among other fields.
    receipt_dto belongs to publish/fence logic: queuing must not count as a verified publish when
    device, lease, or engine manifest conditions are unmet.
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




def invalid_publication_provenance() -> Problem:
    """Unify external feedback when compilation information referenced by the receipt is missing or inconsistent."""
    return Problem(
        409,
        "INVALID_RECEIPT",
        "Validation provenance or compiled bytes are missing or inconsistent",
    )


async def verify_publication_provenance(
    job: JobRow,
    receipt: ValidationReceiptRow,
    snapshot: dict[str, Any],
    read_artifact: Callable[[str], Awaitable[InlineArtifact]],
) -> None:
    """Check the snapshot, manifest, receipt, entry, and actual bytes by one rule."""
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
            from srv.resources.datasets.services.connected_datasets import checksum, project_source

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
