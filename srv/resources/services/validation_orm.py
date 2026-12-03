"""Freeze and dispatch workspace resource validation jobs.

The same installation lock protects the idempotency key, compilation artifact, and audit.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import uuid4

from asgiref.sync import async_to_sync, sync_to_async

from srv.config.settings import Settings
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.services.local_compiler import LOCAL_COMPILER_PREFERENCE
from srv.persistence.django_orm import database_utc
from srv.resources.datasets.services.connected_datasets import http_capabilities, project_source
from srv.resources.services.resource import (
    SnapshotTarget,
    document_hash,
    validation_can_retry,
    validation_snapshot,
)

if TYPE_CHECKING:
    from srv.execution.models import JobRow
    from srv.execution.services.local_compiler import LocalCompiler


def freeze_validation_draft(
    alias: str,
    settings: Settings,
    employee_id: str,
    target: SnapshotTarget,
) -> dict[str, Any]:
    """Freeze the Django persistence view needed for validation; all queries reuse the same transaction connection."""
    from srv.resources.models import ResourceVersionRow
    from srv.resources.resource_references_orm import (
        authorize_native_dataset,
        freeze_native_identities,
    )

    versions = ResourceVersionRow.objects.using(alias).filter(workspace_id=target.workspace_id)

    async def published(identifier: str) -> ResourceVersionRow:
        version = await versions.filter(business_id=identifier).afirst()
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        return version

    async def verify_dataset(document: dict[str, Any]) -> None:
        await sync_to_async(authorize_native_dataset)(
            alias,
            settings,
            target.workspace_id,
            employee_id,
            document["source"]["environmentVersionId"],
            document,
        )

    async def freeze_identities(roles: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return await sync_to_async(freeze_native_identities)(alias, target.workspace_id, roles)

    return async_to_sync(validation_snapshot)(
        target,
        settings.validation_engine_version,
        published_version=published,
        verify_dataset=verify_dataset,
        freeze_identities=freeze_identities,
    )


def enqueue_resource_validation(
    alias: str,
    employee: str,
    workspace_id: str,
    resource_id: str,
    revision: int,
    engine: str,
    snapshot: dict[str, Any],
    local_compiler: LocalCompiler | None,
) -> tuple[JobRow, bool]:
    """Deduplicate by frozen input and, when needed, hand over the failed job's retry key.

    Write the artifact, new job, and domain audit in the current transaction.
    """
    from srv.execution.models import JobRow
    from srv.operations.domain_audit_orm import record_domain_audit
    from srv.reports.artifact_orm import store_native_artifact

    editor = "USER:" + employee
    key = document_hash(
        {
            "resourceId": resource_id,
            "revision": revision,
            "sourceHash": snapshot["sourceHash"],
        }
    )
    jobs = JobRow.objects.using(alias)
    existing = jobs.filter(
        workspace_id=workspace_id, validation_key=key, has_validation_key=True
    ).first()
    if existing is not None:
        if not validation_can_retry(existing, resource_id):
            return existing, False
        jobs.filter(pk=existing.pk).update(
            validation_key="", has_validation_key=False, updated_by=editor
        )
    job_id = str(uuid4())
    snapshot_hash = store_native_artifact(alias, workspace_id, canonical_bytes(snapshot), editor)
    device_source = project_source(snapshot)
    manifest = {
        "schemaVersion": "1.0",
        "workspaceId": workspace_id,
        "jobId": job_id,
        "snapshotSha256": store_native_artifact(
            alias, workspace_id, canonical_bytes(device_source), editor
        ),
        "engineVersion": engine,
        "kind": "VALIDATE",
        "resourceId": resource_id,
        "revision": revision,
        "sourceHash": snapshot["sourceHash"],
    }
    manifest_hash = store_native_artifact(alias, workspace_id, canonical_bytes(manifest), editor)
    local = local_compiler
    preference = (
        {}
        if local is None
        else {
            "server_compile_preferred_node": local.node_id,
            "has_server_compile_preferred_node": True,
            "server_compile_preferred_until": database_utc(alias) + LOCAL_COMPILER_PREFERENCE,
            "has_server_compile_preferred_until": True,
        }
    )
    job = jobs.create(
        business_id=job_id,
        workspace_id=workspace_id,
        kind="VALIDATE",
        subject_id=resource_id,
        state="QUEUED",
        snapshot_hash=snapshot_hash,
        manifest_hash=manifest_hash,
        validation_key=key,
        has_validation_key=True,
        required_capabilities={
            "engineVersion": engine,
            "compileAssets": True,
            **({"connectedDatasets": "2.0"} if device_source is not snapshot else {}),
            **http_capabilities(snapshot),
        },
        initiator_user_id=employee,
        created_at=now(),
        created_by=editor,
        updated_by=editor,
        **preference,
    )
    record_domain_audit(
        alias,
        editor,
        "resource.validation_queued",
        resource_id,
        actor_id=employee,
        workspace_id=workspace_id,
    )
    return job, True
