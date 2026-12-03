"""Publish resource versions using a persistent receipt and verified compilation artifact.

Employee REST and MCP reuse the same source rules.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from asgiref.sync import async_to_sync, sync_to_async
from django.db.models import Max

from srv.config.settings import Settings
from srv.core.clock import now
from srv.core.problem import Problem
from srv.resources.services.publish import (
    invalid_publication_provenance,
    verify_publication_provenance,
)
from srv.resources.services.resource import (
    require_draft_revision,
    SnapshotTarget,
    asset_references,
    document_hash,
)
from srv.resources.services.validation_orm import freeze_validation_draft

if TYPE_CHECKING:
    from srv.reports.models import ArtifactRow
    from srv.resources.models import (
        ResourceDraftRow,
        ResourceRow,
        ResourceVersionRow,
        ValidationReceiptRow,
    )


def verify_resource_publication(
    alias: str,
    settings: Settings,
    employee: str,
    resource: ResourceRow,
    draft: ResourceDraftRow,
    revision: int,
    receipt_id: str,
) -> tuple[ValidationReceiptRow, dict[str, Any]]:
    """Recheck the expected draft revision, same-workspace job, and receipt.

    Validate publish eligibility with the source re-frozen this time and the actual artifact bytes.
    """
    from srv.execution.models import JobRow
    from srv.reports.artifact_orm import read_native_artifact
    from srv.resources.models import ValidationReceiptRow

    require_draft_revision(draft, revision)
    workspace_id, resource_id = resource.workspace_id, resource.business_id
    receipts = ValidationReceiptRow.objects.using(alias).filter(workspace_id=workspace_id)
    receipt = receipts.filter(
        business_id=receipt_id,
        resource_id=resource_id,
        revision=draft.revision,
    ).first()
    if receipt is None:
        raise Problem(409, "INVALID_RECEIPT", "Receipt does not match this draft")
    target = SnapshotTarget(
        workspace_id, resource_id, resource.kind, draft.revision, draft.document_json
    )
    snapshot = freeze_validation_draft(alias, settings, employee, target)
    if (
        receipt.source_hash != snapshot["sourceHash"]
        or receipt.engine_version != snapshot["engineVersion"]
    ):
        raise Problem(409, "INVALID_RECEIPT", "Receipt source or engine does not match")
    job = (
        JobRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            business_id=receipt.job_id,
        )
        .first()
    )
    if job is None:
        raise invalid_publication_provenance()

    async def artifact(digest: str) -> ArtifactRow:
        return await sync_to_async(read_native_artifact)(alias, workspace_id, digest)

    async_to_sync(verify_publication_provenance)(job, receipt, snapshot, artifact)
    return receipt, snapshot


def publish_verified_resource(
    alias: str,
    employee: str,
    resource: ResourceRow,
    draft: ResourceDraftRow,
    receipt: ValidationReceiptRow,
    snapshot: dict[str, Any],
) -> tuple[ResourceVersionRow, bool]:
    """Register the new version and direct dependencies in the same installation transaction.

    Republishing the original revision must confirm the original compilation material and source are
    consistent.
    """
    from srv.operations.domain_audit_orm import record_domain_audit
    from srv.resources.models import ResourceDependencyRow, ResourceVersionRow, ValidationReceiptRow

    editor = "USER:" + employee
    workspace_id, resource_id = resource.workspace_id, resource.business_id
    receipts = ValidationReceiptRow.objects.using(alias).filter(workspace_id=workspace_id)
    versions = ResourceVersionRow.objects.using(alias).filter(
        workspace_id=workspace_id,
        resource_id=resource_id,
    )
    existing = versions.filter(draft_revision=draft.revision).first()
    digest = document_hash(draft.document_json)
    if existing is not None:
        original = receipts.filter(business_id=existing.receipt_id).first()
        if original is None or original.compiled_bundle_sha256 != receipt.compiled_bundle_sha256:
            raise Problem(
                409,
                "REPRODUCIBILITY_CONFLICT",
                "This immutable revision already binds different compiled artifacts",
            )
        if (
            existing.source_hash != snapshot["sourceHash"]
            or existing.engine_version != snapshot["engineVersion"]
            or existing.sha256 != digest
        ):
            raise Problem(
                409,
                "REVISION_ALREADY_PUBLISHED",
                "This revision was published with a different source or engine; save a new revision",
            )
        return existing, False
    number = versions.aggregate(latest=Max("version_no"))["latest"] or 0
    identifier = snapshot["validationTarget"]["versionId"]
    version = versions.create(
        business_id=identifier,
        workspace_id=workspace_id,
        resource_id=resource_id,
        kind=resource.kind,
        version_no=number + 1,
        draft_revision=draft.revision,
        document_json=draft.document_json,
        sha256=digest,
        source_hash=snapshot["sourceHash"],
        engine_version=snapshot["engineVersion"],
        receipt_id=receipt.business_id,
        published_by=employee,
        published_at=now(),
        created_by=editor,
        updated_by=editor,
    )
    ResourceDependencyRow.objects.using(alias).bulk_create(
        [
            ResourceDependencyRow(
                workspace_id=workspace_id,
                version_id=identifier,
                dependency_version_id=dependency,
                created_by=editor,
                updated_by=editor,
            )
            for dependency, _ in asset_references(draft.document_json)
        ]
    )
    resource.latest_version_id = identifier
    resource.has_latest_version_id = True
    resource.status = "PUBLISHED"
    resource.updated_by = editor
    resource.save(
        update_fields=["latest_version_id", "has_latest_version_id", "status", "updated_by"]
    )
    record_domain_audit(
        alias,
        editor,
        "resource.published",
        identifier,
        actor_id=employee,
        workspace_id=workspace_id,
    )
    return version, True
