"""核对尚未结算的制品发布和证据保留期，在维护事务中登记需要提交后删除的实际存储实例。"""

from dataclasses import dataclass
from datetime import datetime, timedelta

from django.db.models import CharField, Exists, OuterRef, Q, QuerySet
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.bundles.models import BundleRow
from srv.config.settings import Settings
from srv.core.models import PublishedRow
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.reports.artifact_orm import queue_native_artifact_deletion
from srv.reports.models import (
    ArtifactPublicationRow,
    ArtifactRow,
    AttemptUploadRow,
    OfflineImportUploadRow,
)
from srv.reports.services.artifact import RAW_KINDS
from srv.resources.models import ValidationReceiptRow


@dataclass(frozen=True)
class _Retention:
    """保存当前维护事务的数据库别名、已授权工作区、操作者和数据库时间，供恢复与保留扫描共用。"""

    alias: str
    actor: str
    workspace: str
    clock: datetime

    def scoped[Row: PublishedRow](self, model: type[Row]) -> QuerySet[Row]:
        """先按本次已授权工作区限定制品查询，再应用摘要、围栏或上传编号，防止清理邻近工作区的对象。"""
        return model.objects.using(self.alias).filter(workspace_id=self.workspace)

    def retire(self, row: ArtifactRow) -> None:
        """在事务内标记已过期制品，记录外置对象的准确存储实例及重试信息，实际删除交由提交后操作。"""
        fields = {"expired_at": self.clock, "has_expired_at": True, "updated_by": self.actor}
        if row.storage_backend == "INLINE":
            fields.update(
                content=b"",
                has_content=False,
                deleted_at=self.clock,
                has_deleted_at=True,
            )
        else:
            queue_native_artifact_deletion(
                self.alias,
                self.workspace,
                row.sha256,
                row.storage_backend,
                row.storage_incarnation if row.has_storage_incarnation else None,
                self.actor,
            )
        self.scoped(ArtifactRow).filter(pk=row.pk).update(**fields)

    def offline_uploads(self, digest: str) -> QuerySet[OfflineImportUploadRow]:
        """限定工作区内仍可能引用同一摘要的离线传输，用于判断当前维护批次能否退役共享的存储实例。"""
        return self.scoped(OfflineImportUploadRow).filter(sha256=digest, has_expired_at=False)

    def online_uploads(self, digest: str) -> QuerySet[AttemptUploadRow]:
        """查询本次工作区中尚处在有效期的在线上传，为并发分片传输和证据注册保留其引用的制品字节。"""
        return self.scoped(AttemptUploadRow).filter(sha256=digest, has_expired_at=False)

    def recover_publications(self, limit: int) -> None:
        """按已完成引用恢复对应发布，正在上传的制品保留原围栏，确认孤立的存储实例才进入删除队列。"""
        publications = self.scoped(ArtifactPublicationRow)
        pending = list(publications.filter(state="PENDING").order_by("business_id")[:limit])
        active_job = self.scoped(JobRow).filter(
            business_id=OuterRef("job_id"),
            has_active_attempt_id=True,
            active_attempt_id_value=OuterRef("business_id"),
            fence=OuterRef("fencing_token"),
        )
        active = (
            self.scoped(AttemptRow)
            .filter(
                Exists(active_job),
                lease_expires_at__gt=self.clock,
            )
            .exclude(phase="FINISHED")
        )
        for publication in pending:
            artifact = (
                self.scoped(ArtifactRow)
                .filter(
                    sha256=publication.sha256,
                    has_expired_at=False,
                    storage_backend=publication.storage_backend,
                    has_storage_incarnation=True,
                    storage_incarnation=publication.business_id,
                )
                .first()
            )
            if artifact is not None:
                offline = self.offline_uploads(publication.sha256)
                online = self.online_uploads(publication.sha256)
                if offline.filter(state="COMPLETE").exists():
                    publications.filter(pk=publication.pk).update(
                        state="COMMITTED", updated_by=self.actor
                    )
                    continue
                if offline.filter(expires_at__gt=self.clock).exists():
                    continue
                if online.filter(complete=True).exists():
                    publications.filter(pk=publication.pk).update(
                        state="COMMITTED", updated_by=self.actor
                    )
                    continue
                if online.filter(attempt_id__in=active.values("business_id")).exists():
                    continue
                self.retire(artifact)
            else:
                queue_native_artifact_deletion(
                    self.alias,
                    self.workspace,
                    publication.sha256,
                    publication.storage_backend,
                    publication.business_id,
                    self.actor,
                )

    def _offline_pins(self, digest: str) -> bool:
        return (
            self.offline_uploads(digest)
            .filter(Q(state="COMPLETE") | Q(expires_at__gt=self.clock))
            .exists()
        )

    def _pinned(self, digest: str) -> bool:
        """证据到期后核对冻结输入、编译回执和归档是否仍持有同摘要内容，确认所有引用释放后再回收。"""
        jobs = self.scoped(JobRow).alias(
            cleanup_hash=Cast(
                KeyTextTransform("cleanupSnapshotSha256", "required_capabilities"), CharField()
            ),
        )
        snapshots = Q(snapshot_hash=digest) | Q(manifest_hash=digest)
        roots = (
            self.scoped(BundleRow).filter(snapshots | Q(archive_hash=digest)),
            jobs.filter(snapshots | Q(cleanup_hash=digest)),
            self.scoped(RunRow).filter(snapshot_hash=digest),
            self.scoped(CaseExecutionRow).filter(source_snapshot_hash=digest),
            self.scoped(AttemptRow).filter(snapshots),
            self.scoped(ValidationReceiptRow).filter(compiled_bundle_sha256=digest),
        )
        return any(root.exists() for root in roots)

    def expire_online(self, upload: AttemptUploadRow) -> int:
        """标记保留期已过的原始证据，以同工作区的其他持有者和引用判断实际存储实例可否一并退役。"""
        count = 0
        if not upload.has_expired_at:
            self.scoped(AttemptUploadRow).filter(pk=upload.pk).update(
                expired_at=self.clock,
                has_expired_at=True,
                updated_by=self.actor,
            )
            record_domain_audit(
                self.alias,
                self.actor,
                "artifact.expired",
                upload.business_id,
                workspace_id=self.workspace,
                occurred_at=self.clock,
            )
            count = 1
        artifact = (
            self.scoped(ArtifactRow)
            .filter(
                sha256=upload.sha256,
                has_expired_at=False,
            )
            .first()
        )
        if (
            artifact is not None
            and not self.online_uploads(upload.sha256).exists()
            and not self._offline_pins(upload.sha256)
            and not self._pinned(upload.sha256)
        ):
            self.retire(artifact)
        return count

    def expire_offline(self, limit: int, after: str) -> tuple[int, str, bool]:
        """按本次剩余批次预算标记过期补传，再依其他有效传输的当前引用决定是否保留共享的存储数据。"""
        writes = self.scoped(OfflineImportUploadRow)
        rows = list(
            writes.filter(
                business_id__gt=after,
                has_expired_at=False,
                expires_at__lte=self.clock,
            )
            .defer("content")
            .order_by("business_id")[: limit + 1]
        )
        for upload in rows[:limit]:
            writes.filter(pk=upload.pk).update(
                expired_at=self.clock,
                has_expired_at=True,
                content=b"",
                has_content=False,
                updated_by=self.actor,
            )
            if self._offline_pins(upload.sha256) or self.online_uploads(upload.sha256).exists():
                continue
            artifact = (
                self.scoped(ArtifactRow)
                .filter(
                    sha256=upload.sha256,
                    has_expired_at=False,
                )
                .exclude(storage_backend="INLINE")
                .first()
            )
            if artifact is not None:
                self.retire(artifact)
        completed = rows[:limit]
        return len(completed), completed[-1].business_id if completed else after, len(rows) > limit


def expire_artifacts(
    alias: str, actor: str, settings: Settings, workspace: str, limit: int, cursor: str
) -> tuple[int, bool, str | None]:
    """在安装事务内按预算恢复发布并扫描在线或离线证据，保存处理结果及可交给下一次请求的游标。"""
    clock = database_utc(alias)
    retained = _Retention(alias, actor, workspace, clock)
    retained.recover_publications(limit)
    offline_cursor = cursor[8:] if cursor.startswith("offline:") else None
    online = []
    attempts = retained.scoped(AttemptRow).filter(
        phase="FINISHED",
        has_finished_at=True,
        finished_at_value__lt=clock
        - timedelta(
            days=min(settings.artifact_retention_days, settings.artifact_success_retention_days),
        ),
        job_id__in=retained.scoped(JobRow).filter(kind="TEST").values("business_id"),
    )
    if offline_cursor is None:
        online = list(
            retained.scoped(AttemptUploadRow)
            .filter(
                attempt_id__in=attempts.values("business_id"),
                business_id__gt=cursor,
            )
            .defer("content")
            .order_by("business_id")[: limit + 1]
        )
    history = {
        row.business_id: row
        for row in attempts.filter(business_id__in=[upload.attempt_id for upload in online[:limit]])
    }
    count = 0
    for upload in online[:limit]:
        attempt = history[upload.attempt_id]
        days = (
            settings.artifact_success_retention_days
            if attempt.outcome == "PASSED"
            else settings.artifact_retention_days
        )
        if (
            attempt.finished_at is not None
            and attempt.finished_at < clock - timedelta(days=days)
            and upload.metadata_json["kind"] in RAW_KINDS
        ):
            count += retained.expire_online(upload)
    if len(online) > limit:
        return count, True, online[limit - 1].business_id
    offline_count, last, more = retained.expire_offline(limit - len(online), offline_cursor or "")
    return count + offline_count, more, f"offline:{last}" if more else None
