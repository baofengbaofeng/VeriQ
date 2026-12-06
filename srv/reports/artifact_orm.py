"""Immutable artifacts are read and written by current workspace and content digest.

Old external instances keep deletion records.
"""

from hashlib import sha256
from pathlib import Path
from uuid import uuid4


from django.db.models import QuerySet

from srv.reports.models import ArtifactDeletionRow, ArtifactPublicationRow, ArtifactRow
from srv.operations.models import InstallationRow
from srv.persistence.django_orm import database_utc
from srv.core.file_volume import initial_volume
from srv.persistence.optional_values import ABSENT_TIME
from srv.core.problem import Problem
from srv.reports.services.artifact import ArtifactStore, FileArtifactStore, S3ArtifactStore
from srv.config.settings import Settings


def bind_native_volume(alias: str, root: Path, actor: str, *, adopt: bool = False) -> str:
    """The caller already holds the installation lock.

    Before binding, check the actual storage instance of existing live bytes and the retirement
    barrier.
    """
    installation = InstallationRow.objects.using(alias).get(singleton_key=1)
    if installation.has_file_volume_id:
        return installation.file_volume_id
    live = ArtifactRow.objects.using(alias).filter(storage_backend="FILE")
    publications = ArtifactPublicationRow.objects.using(alias).filter(storage_backend="FILE")
    deletions = ArtifactDeletionRow.objects.using(alias).filter(storage_backend="FILE")
    if not adopt:
        if live.exists() or publications.exists() or deletions.exists():
            raise Problem(
                503, "ARTIFACT_VOLUME_UNBOUND", "Verify the original volume with bind-file-volume"
            )
    else:
        if publications.filter(state="PENDING").exists():
            raise Problem(
                409, "ARTIFACT_VOLUME_PENDING", "Reconcile pending FILE publications before binding"
            )
        _verify_files(root, live, deletions)
    installation.file_volume_id = initial_volume(root)
    installation.has_file_volume_id = True
    installation.updated_by = actor
    installation.save(
        using=alias, update_fields=["file_volume_id", "has_file_volume_id", "updated_by"]
    )
    return installation.file_volume_id


def _verify_files(
    root: Path, live: QuerySet[ArtifactRow], deletions: QuerySet[ArtifactDeletionRow]
) -> None:
    store = FileArtifactStore(root)
    identities = live.filter(has_expired_at=False).values_list(
        "workspace_id",
        "sha256",
        "size_bytes",
        "storage_incarnation",
        "has_storage_incarnation",
    )
    for workspace_id, digest, size, incarnation, present in identities.iterator():
        store.read_verified(workspace_id, digest, size, incarnation if present else None)
    for row in deletions.iterator():
        if not row.has_deleted_at:
            raise Problem(
                409,
                "ARTIFACT_VOLUME_PENDING",
                "Reconcile pending FILE deletions before binding",
            )
        store.check_retired(
            row.workspace_id,
            row.sha256,
            row.storage_incarnation if row.has_storage_incarnation else None,
        )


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
    """Read and verify unexpired inline artifacts."""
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


def queue_native_artifact_deletion(
    alias: str, row: ArtifactRow | ArtifactPublicationRow, actor: str
) -> None:
    """Register an external deletion by workspace, digest, and storage instance, revoking its publish fence."""
    incarnation: str | None
    if isinstance(row, ArtifactPublicationRow):
        incarnation = row.business_id
    else:
        incarnation = row.storage_incarnation if row.has_storage_incarnation else None
    if incarnation is not None:
        ArtifactPublicationRow.objects.using(alias).filter(
            business_id=incarnation,
            workspace_id=row.workspace_id,
        ).update(state="RETIRED", updated_by=actor)
    ArtifactDeletionRow.objects.using(alias).get_or_create(
        workspace_id=row.workspace_id,
        sha256=row.sha256,
        storage_backend=row.storage_backend,
        storage_incarnation=incarnation or "",
        has_storage_incarnation=incarnation is not None,
        defaults={"business_id": str(uuid4()), "created_by": actor, "updated_by": actor},
    )


def store_native_artifact(
    alias: str, workspace_id: str, content: bytes, actor: str, media_type: str = "application/json"
) -> str:
    """Write fixed byte content and media type into an inline artifact of the current workspace."""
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
            queue_native_artifact_deletion(alias, row, actor)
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
    """Resolve the actual storage backend for the current installation.

    On the first write to an empty FILE volume, bind the volume in the installation transaction.
    """
    if backend == "INLINE":
        return None
    if backend == "FILE":
        installation = InstallationRow.objects.using(alias).get(singleton_key=1)
        root = Path(settings.artifact_directory)
        if installation.has_file_volume_id:
            return FileArtifactStore(root, installation.file_volume_id)
        if bind_actor is None:
            raise Problem(
                503, "ARTIFACT_VOLUME_UNBOUND", "Verify the original volume with bind-file-volume"
            )
        return FileArtifactStore(root, bind_native_volume(alias, root, bind_actor))
    if not settings.artifact_s3_bucket:
        raise Problem(503, "ARTIFACT_STORE_UNAVAILABLE", "S3 bucket is not configured")
    return S3ArtifactStore(
        settings.artifact_s3_bucket, settings.artifact_s3_endpoint, settings.artifact_s3_region
    )
