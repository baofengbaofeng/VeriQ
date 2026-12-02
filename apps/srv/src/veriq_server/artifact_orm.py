"""不可变制品按当前工作区和内容摘要读写，旧外部实例保留删除记录。"""

from datetime import datetime
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

from django.db import connections

from .control_orm import ArtifactDeletionRow, ArtifactPublicationRow, ArtifactRow, InstallationRow
from .file_volume import initial_volume
from .optional_values import ABSENT_TIME
from .service import Problem
from .services.artifact import ArtifactStore, FileArtifactStore, S3ArtifactStore
from .settings import Settings


def database_utc(alias: str) -> datetime:
    """使用当前 MySQL 事务时间为期限和保留记录取 UTC 时刻。"""
    with connections[alias].cursor() as cursor:
        cursor.execute("SELECT UTC_TIMESTAMP(6)")
        row = cursor.fetchone()
    assert row is not None and isinstance(row[0], datetime)
    return row[0]


def _verified(row: ArtifactRow | None, digest: str) -> ArtifactRow:
    if (
        row is None
        or not row.has_content
        or row.has_expired_at
        or (row.size_bytes != len(row.content) or digest != sha256(row.content).hexdigest())
    ):
        raise Problem(409, "INVALID_ARTIFACT", "Immutable artifact missing or corrupt")
    return row


def read_native_artifact(alias: str, workspace_id: str, digest: str) -> ArtifactRow:
    """读取并核验未过期的内联制品。"""
    row = (
        ArtifactRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            sha256=digest,
            has_content=True,
            has_expired_at=False,
        )
        .first()
    )
    return _verified(row, digest)


def _retire(alias: str, row: ArtifactRow, actor: str) -> None:
    if row.has_storage_incarnation:
        ArtifactPublicationRow.objects.using(alias).filter(
            business_id=row.storage_incarnation,
            workspace_id=row.workspace_id,
        ).update(state="RETIRED", updated_by=actor)
    ArtifactDeletionRow.objects.using(alias).get_or_create(
        workspace_id=row.workspace_id,
        sha256=row.sha256,
        storage_backend=row.storage_backend,
        storage_incarnation=row.storage_incarnation,
        has_storage_incarnation=row.has_storage_incarnation,
        defaults={"business_id": str(uuid4()), "created_by": actor, "updated_by": actor},
    )


def store_native_artifact(
    alias: str, workspace_id: str, content: bytes, actor: str, media_type: str = "application/json"
) -> str:
    """将固定字节内容和媒体类型写入当前工作区的内联制品。"""
    digest = sha256(content).hexdigest()
    rows = ArtifactRow.objects.using(alias)
    row = rows.select_for_update().filter(workspace_id=workspace_id, sha256=digest).first()
    if row is None:
        rows.create(
            workspace_id=workspace_id,
            sha256=digest,
            content=content,
            has_content=True,
            size_bytes=len(content),
            media_type=media_type,
            created_at=database_utc(alias),
            created_by=actor,
            updated_by=actor,
        )
    elif not row.has_content or row.has_expired_at:
        if row.storage_backend != "INLINE" and not row.has_expired_at:
            _retire(alias, row, actor)
        rows.filter(pk=row.pk).update(
            created_at=database_utc(alias),
            updated_by=actor,
            content=content,
            has_content=True,
            storage_backend="INLINE",
            storage_incarnation="",
            has_storage_incarnation=False,
            expired_at=ABSENT_TIME,
            has_expired_at=False,
            deleted_at=ABSENT_TIME,
            has_deleted_at=False,
        )
    else:
        _verified(row, digest)
    return digest


def native_artifact_store(
    alias: str, settings: Settings, backend: str, *, bind_actor: str | None = None
) -> ArtifactStore | None:
    """解析实际存储后端。初次写入空 FILE 卷时在安装事务中绑定卷。"""
    if backend == "INLINE":
        return None
    if backend == "FILE":
        installation = InstallationRow.objects.using(alias).get(singleton_key=1)
        root = Path(settings.artifact_directory)
        if not installation.has_file_volume_id:
            if bind_actor is None or any(
                model.objects.using(alias).filter(storage_backend="FILE").exists()
                for model in (ArtifactRow, ArtifactPublicationRow, ArtifactDeletionRow)
            ):
                raise Problem(
                    503,
                    "ARTIFACT_VOLUME_UNBOUND",
                    "Verify the original volume with bind-file-volume",
                )
            installation.file_volume_id = initial_volume(root)
            installation.has_file_volume_id = True
            installation.updated_by = bind_actor
            installation.save(update_fields=["file_volume_id", "has_file_volume_id", "updated_by"])
        return FileArtifactStore(root, installation.file_volume_id)
    if not settings.artifact_s3_bucket:
        raise Problem(503, "ARTIFACT_STORE_UNAVAILABLE", "S3 bucket is not configured")
    return S3ArtifactStore(
        settings.artifact_s3_bucket, settings.artifact_s3_endpoint, settings.artifact_s3_region
    )
