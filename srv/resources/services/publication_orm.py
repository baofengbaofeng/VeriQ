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


# MCP, HTTP and Agent publication use the same verification signature under their workspace lock.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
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
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.models import JobRow

    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.reports.artifact_orm import read_native_artifact

    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ValidationReceiptRow

    require_draft_revision(draft, revision)
    receipt = (
        ValidationReceiptRow.objects.using(alias)
        .filter(
            workspace_id=resource.workspace_id,
            business_id=receipt_id,
            resource_id=resource.business_id,
            revision=draft.revision,
        )
        .first()
    )
    if receipt is None:
        raise Problem(409, "INVALID_RECEIPT", "Receipt does not match this draft")
    target = SnapshotTarget(
        resource.workspace_id,
        resource.business_id,
        resource.kind,
        draft.revision,
        draft.document_json,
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
            workspace_id=resource.workspace_id,
            business_id=receipt.job_id,
        )
        .first()
    )
    if job is None:
        raise invalid_publication_provenance()

    async def artifact(digest: str) -> ArtifactRow:
        return await sync_to_async(read_native_artifact)(alias, resource.workspace_id, digest)

    async_to_sync(verify_publication_provenance)(job, receipt, snapshot, artifact)
    return receipt, snapshot


# MCP, HTTP and Agent callers supply the verified receipt and the exact frozen publication snapshot.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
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
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.domain_audit_orm import record_domain_audit

    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ResourceDependencyRow, ResourceVersionRow

    editor = "USER:" + employee
    versions = ResourceVersionRow.objects.using(alias).filter(
        workspace_id=resource.workspace_id,
        resource_id=resource.business_id,
    )
    existing = versions.filter(draft_revision=draft.revision).first()
    digest = document_hash(draft.document_json)
    if existing is not None:
        _verify_republication(alias, existing, receipt, snapshot, digest)
        return existing, False
    identifier = snapshot["validationTarget"]["versionId"]
    version = versions.create(
        business_id=identifier,
        workspace_id=resource.workspace_id,
        resource_id=resource.business_id,
        kind=resource.kind,
        version_no=(versions.aggregate(latest=Max("version_no"))["latest"] or 0) + 1,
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
                workspace_id=resource.workspace_id,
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
        workspace_id=resource.workspace_id,
    )
    return version, True


def _verify_republication(
    alias: str,
    existing: ResourceVersionRow,
    receipt: ValidationReceiptRow,
    snapshot: dict[str, Any],
    digest: str,
) -> None:
    # The publication queries are configured after Django initializes its model registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ValidationReceiptRow

    original = (
        ValidationReceiptRow.objects.using(alias)
        .filter(workspace_id=existing.workspace_id, business_id=existing.receipt_id)
        .first()
    )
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
