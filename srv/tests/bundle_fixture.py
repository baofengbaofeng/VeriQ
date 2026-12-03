"""Seed archived records through a Django connection for historical queries and browser pagination.

The online historical read model continues to map only the publicly required fields.
"""

from uuid import uuid4

from django.db import connections

from srv.bundles.models import BundleRow
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.reports.artifact_orm import store_native_artifact
from srv.reports.models import OfflineImportRow


def seed_bundle(
    alias: str, workspace: str, user: str, *, identifier: str | None = None
) -> BundleRow:
    """Write a historical bundle with real foreign keys and artifact digests.

    Use synthetic signature bytes to verify the current metadata entry point.
    """
    identifier = identifier or str(uuid4())
    actor = f"USER:{user}"
    manifest = store_native_artifact(
        alias, workspace, canonical_bytes({"bundleId": identifier}), actor
    )
    snapshot = store_native_artifact(
        alias, workspace, canonical_bytes({"workspaceId": workspace}), actor
    )
    archive = store_native_artifact(
        alias,
        workspace,
        b"retained bundle metadata fixture",
        actor,
        "application/octet-stream",
    )
    with connections[alias].cursor() as cursor:
        cursor.execute(
            "INSERT INTO veriq_bundles "
            "(business_id, workspace_id, exported_by, manifest_hash, archive_hash, snapshot_hash, "
            "signature, validation_status, created_by, created_at, updated_by) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, 'VALIDATED', %s, %s, %s)",
            (
                identifier,
                workspace,
                user,
                manifest,
                archive,
                snapshot,
                bytes(range(64)),
                actor,
                now(),
                actor,
            ),
        )
    return BundleRow.objects.using(alias).get(business_id=identifier)


def seed_offline_import(
    alias: str,
    bundle: BundleRow,
    user: str,
    run_id: str,
    local_run_id: str,
    request_hash: str,
) -> OfflineImportRow:
    """Create an offline import pointing at a saved bundle and run.

    Each report test then fills in its own attempt and evidence.
    """
    identifier = str(uuid4())
    actor = f"USER:{user}"
    declared = canonical_bytes({"localRunId": local_run_id}).decode()
    verified = canonical_bytes(
        {"source": "OFFLINE_IMPORT", "officialGatePassed": False}
    ).decode()
    with connections[alias].cursor() as cursor:
        cursor.execute(
            "INSERT INTO veriq_offline_imports "
            "(business_id, workspace_id, bundle_id, local_run_id, actor_id, run_id, request_hash, "
            "declared, verified, created_by, created_at, updated_by) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (
                identifier,
                bundle.workspace_id,
                bundle.business_id,
                local_run_id,
                user,
                run_id,
                request_hash,
                declared,
                verified,
                actor,
                now(),
                actor,
            ),
        )
    return OfflineImportRow.objects.using(alias).get(business_id=identifier)
