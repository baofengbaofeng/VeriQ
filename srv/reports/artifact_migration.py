"""Move historical report bytes from their registered FILE volume to the configured shared store."""

from dataclasses import dataclass
from functools import partial
from uuid import uuid4

from django.db.models import QuerySet

from srv.config.settings import Settings
from srv.persistence.django_orm import run_orm_transaction
from srv.reports.artifact_orm import native_artifact_store, queue_native_artifact_deletion
from srv.reports.models import ArtifactDeletionRow, ArtifactPublicationRow, ArtifactRow
from srv.reports.services.artifact import ArtifactStore

MIGRATION_ACTOR = "SYSTEM:REPORT-ARTIFACT-MIGRATION"


@dataclass(frozen=True)
class _Copy:
    row: ArtifactRow
    source: ArtifactStore
    destination: ArtifactStore | None
    target_id: str


def _live_files(alias: str) -> "QuerySet[ArtifactRow]":
    return (
        ArtifactRow.objects.using(alias)
        .filter(storage_backend="FILE", has_expired_at=False, has_deleted_at=False)
        .defer("content")
    )


def _available(alias: str, row: ArtifactRow) -> bool:
    if not row.has_storage_incarnation:
        return True
    return (
        not ArtifactPublicationRow.objects.using(alias)
        .filter(
            workspace_id=row.workspace_id,
            business_id=row.storage_incarnation,
        )
        .exclude(state="COMMITTED")
        .exists()
    )


def _prepare(alias: str, settings: Settings, pk: int) -> _Copy | None:
    row = _live_files(alias).filter(pk=pk).first()
    if row is None or not _available(alias, row):
        return None
    source = native_artifact_store(alias, settings, "FILE")
    assert source is not None
    destination = native_artifact_store(alias, settings, settings.attachment_backend)
    target_id = ""
    if destination is not None:
        # A crash anywhere after the put must leave a durable, independently retireable target.
        target_id = str(uuid4())
        ArtifactDeletionRow.objects.using(alias).create(
            business_id=target_id,
            workspace_id=row.workspace_id,
            sha256=row.sha256,
            storage_backend="S3",
            storage_incarnation=target_id,
            has_storage_incarnation=True,
            created_by=MIGRATION_ACTOR,
            updated_by=MIGRATION_ACTOR,
        )
    return _Copy(row, source, destination, target_id)


def _publish(alias: str, copy: _Copy, content: bytes) -> bool:
    row = copy.row
    original = _live_files(alias).filter(
        pk=row.pk,
        workspace_id=row.workspace_id,
        sha256=row.sha256,
        size_bytes=row.size_bytes,
        storage_incarnation=row.storage_incarnation,
        has_storage_incarnation=row.has_storage_incarnation,
    )
    if not original.exists() or not _available(alias, row):
        return False
    if copy.destination is not None:
        # The retire worker changes updated_by under the same lock before starting external I/O.
        claimed, _ = (
            ArtifactDeletionRow.objects.using(alias)
            .filter(
                business_id=copy.target_id,
                has_deleted_at=False,
                created_by=MIGRATION_ACTOR,
                updated_by=MIGRATION_ACTOR,
            )
            .delete()
        )
        if not claimed:
            return False
    queue_native_artifact_deletion(alias, row, MIGRATION_ACTOR)
    original.update(
        storage_backend="S3" if copy.destination else "INLINE",
        storage_incarnation=copy.target_id,
        has_storage_incarnation=bool(copy.target_id),
        content=b"" if copy.destination else content,
        has_content=copy.destination is None,
        updated_by=MIGRATION_ACTOR,
    )
    return True


async def migrate_report_artifacts(
    alias: str, settings: Settings, limit: int, after_id: int = 0
) -> dict[str, int | bool]:
    """Process one ordered batch, preserving the byte identity, retention age and upload references."""
    if not 1 <= limit <= 1000 or after_id < 0:
        raise ValueError("Expected limit 1–1000 and nonnegative after-id")
    ids = await run_orm_transaction(
        alias,
        lambda: list(
            _live_files(alias)
            .filter(pk__gt=after_id)
            .order_by("pk")
            .values_list("pk", flat=True)[: limit + 1]
        ),
    )
    migrated = 0
    for pk in ids[:limit]:
        copy = await run_orm_transaction(
            alias, partial(_prepare, alias, settings, pk), lock_installation=True
        )
        if copy is None:
            continue
        row = copy.row
        content = await copy.source.read(
            row.workspace_id,
            row.sha256,
            row.size_bytes,
            row.storage_incarnation if row.has_storage_incarnation else None,
        )
        if copy.destination is not None:
            await copy.destination.put(row.workspace_id, row.sha256, content, copy.target_id)
            await copy.destination.read(
                row.workspace_id, row.sha256, row.size_bytes, copy.target_id
            )
        migrated += await run_orm_transaction(
            alias, partial(_publish, alias, copy, content), lock_installation=True
        )
    page = ids[:limit]
    return {
        "migrated": migrated,
        "skipped": len(page) - migrated,
        "afterId": page[-1] if page else after_id,
        "hasMore": len(ids) > limit,
    }
