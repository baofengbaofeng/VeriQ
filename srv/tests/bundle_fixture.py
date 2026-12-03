"""以 Django 连接预置已归档记录供历史查询和浏览器分页使用，线上历史读取模型继续只映射公开所需字段。"""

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
    """写入具有真实外键和制品摘要的历史资源包，使用合成签名字节验证现行元数据入口。"""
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
    """建立指向已保存资源包和运行的离线导入，再由各报告用例填入自己的尝试及证据。"""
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
