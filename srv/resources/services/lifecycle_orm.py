"""使用安装事务及维护游标清理当前工作区的终结数据，保留仍供授权核验、来源追溯和重放读取的事实。"""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
import json
from typing import Any

from django.db.models import QuerySet

from srv.agent.models import AgentTaskRow
from srv.ai.models import AiGenerationRow
from srv.bundles.models import BundleExportRow, BundleRow
from srv.config.settings import Settings
from srv.core.clock import stamp
from srv.core.models import PublishedRow
from srv.core.problem import Problem
from srv.execution.models import (
    AttemptEventRow,
    AttemptRow,
    CaseExecutionRow,
    JobRow,
    ResourceLeaseRow,
    RunRow,
)
from srv.persistence.django_orm import database_utc
from srv.reports.models import (
    ArtifactRow,
    AttemptUploadRow,
    OfflineAttemptRow,
    OfflineImportRow,
    OfflineImportUploadRow,
)
from srv.reports.services.cache_retention_orm import archive_pinned, expire_cache

PHASES = (
    "online",
    "offline",
    "exports",
    "uploads",
    "imports",
    "model-cache",
    "provenance",
    "cache",
)

_ONLINE_FACTS = {
    "business",
    "cleanup",
    "evidence",
    "errorCode",
    "processStopped",
    "processStopScope",
    "stopConfirmation",
}
_CASE_FACTS = {"source", "engineVersion", "validationStatus", "publishedCaseVersionId"}
_ATTEMPT_PROVENANCE = {
    "formalEligible",
    "credentialDeliveryRequired",
    "credentialDeliveryAllowed",
    "runtimeId",
    "workspaceId",
    "requesterId",
    "trustStatus",
    "source",
    "bindingActive",
    "requesterAuthorized",
    "dirty",
}
_IMPORT_FACTS = {"bundleId", "localRunId", "manifestSha256", "dirty", "schemaVersion"}
_MODEL_FACTS = {"providerRevision", "inputTokens", "outputTokens", "errorCode", "pricing"}


def _retain(document: dict[str, Any], fields: set[str]) -> dict[str, Any]:
    """仅投影后续授权、汇总和历史回执仍会读取的字段，把可回收详情与必要的终结事实分开存放。"""
    return {key: value for key, value in document.items() if key in fields}


@dataclass(frozen=True)
class _Lifecycle:
    """批次处理携带已核验主体和同一个数据库时钟，并始终以原工作区限定读取、修改以及回执范围。"""

    alias: str
    actor: str
    workspace: str
    current: datetime
    settings: Settings

    def scoped[Row: PublishedRow](self, model: type[Row]) -> QuerySet[Row]:
        """按已验证工作区创建维护查询范围，让后续筛选、分页及写入只能触及此次请求允许的记录。"""
        return model.objects.using(self.alias).filter(workspace_id=self.workspace)

    def expire_run_analysis(self, run_id: str) -> None:
        """在源报告确实超过保留期之后清除关联任务的分析缓存，继续保留任务执行状态和来源标识。"""
        AgentTaskRow.objects.using(self.alias).filter(
            run_id=run_id,
            analysis__isnull=False,
        ).update(analysis=None, updated_by=self.actor)

    def online(self, attempt: AttemptRow, budget: int) -> tuple[int, bool, int]:
        """核对作业、实际容量和夹具均已结束，再以本批剩余预算清理事件与暂存上传，保留必要回执供重放。"""
        held = (
            self.scoped(ResourceLeaseRow)
            .filter(attempt_id=attempt.business_id)
            .exclude(state="RELEASED")
            .exists()
        )
        pending = (
            self.scoped(JobRow)
            .filter(origin_attempt_id=attempt.business_id, has_origin_attempt_id=True)
            .exclude(state="FINISHED", outcome_value="PASSED", has_outcome=True)
            .exists()
        )
        owner = self.scoped(JobRow).filter(business_id=attempt.job_id).first()
        running = (
            owner is not None
            and owner.has_run_id
            and self.scoped(RunRow)
            .filter(business_id=owner.run_id)
            .exclude(state="FINISHED")
            .exists()
        )
        if (
            held
            or pending
            or owner is None
            or owner.state != "FINISHED"
            or running
            or attempt.facts.get("cleanup") not in {"SUCCEEDED", "NOT_REQUIRED"}
        ):
            return 0, False, budget
        events = self.scoped(AttemptEventRow).filter(attempt_id=attempt.business_id)
        removed = list(events.order_by("sequence").values_list("pk", flat=True)[:budget])
        events.filter(pk__in=removed).delete()
        if not attempt.facts.get("metadataExpiredAt"):
            self.scoped(AttemptRow).filter(pk=attempt.pk).update(
                facts={
                    **_retain(attempt.facts, _ONLINE_FACTS),
                    "metadataExpiredAt": stamp(self.current),
                },
                updated_by=self.actor,
            )
            if owner.has_run_id:
                self.expire_run_analysis(owner.run_id)
        budget -= len(removed)
        if budget <= 0:
            return len(removed), True, budget
        uploads = self.scoped(AttemptUploadRow).filter(
            attempt_id=attempt.business_id, complete=False, has_expired_at=False
        )
        selected = list(uploads.order_by("pk").values_list("pk", flat=True)[: budget + 1])
        uploads.filter(pk__in=selected[:budget]).update(
            expired_at=self.current, has_expired_at=True, content=b"", updated_by=self.actor
        )
        if len(selected) > budget:
            return len(removed) + budget, True, 0
        return 1, False, budget - len(selected) - 1

    def offline(self, row: OfflineAttemptRow) -> bool:
        """按维护批次移除符合期限的离线尝试事件，同时让关联运行的缓存分析一并失效，避免继续显示已清理内容。"""
        if not row.facts.get("metadataExpiredAt"):
            self.scoped(OfflineAttemptRow).filter(pk=row.pk).update(
                document={**row.document, "events": []},
                facts={**row.facts, "metadataExpiredAt": stamp(self.current)},
                updated_by=self.actor,
            )
            run_id = (
                self.scoped(OfflineImportRow)
                .filter(business_id=row.import_id)
                .values_list("run_id", flat=True)
                .first()
            )
            if run_id is not None:
                self.expire_run_analysis(run_id)
        return True

    def export(self, row: BundleRow) -> bool:
        """检查归档保留期、在途补传、导出预订与独立引用，任一条件仍有效时继续保留对应归档的实际字节。"""
        artifacts = self.scoped(ArtifactRow)
        manifest = (
            artifacts.filter(sha256=row.manifest_hash, has_content=True)
            .values_list(
                "content",
                flat=True,
            )
            .first()
        )
        archive = (
            artifacts.filter(
                sha256=row.archive_hash,
                has_expired_at=False,
                storage_backend="INLINE",
            )
            .values_list("pk", flat=True)
            .first()
        )
        if not manifest or archive is None:
            return False
        expires = datetime.fromisoformat(json.loads(manifest)["expiresAt"].replace("Z", "+00:00"))
        expires = expires.astimezone(UTC).replace(tzinfo=None)
        if (
            expires > self.current
            or self.scoped(OfflineImportUploadRow)
            .filter(
                bundle_id=row.business_id,
                has_expired_at=False,
                expires_at__gt=self.current,
            )
            .exists()
            or self.scoped(BundleExportRow)
            .filter(
                bundle_id=row.business_id,
                has_bundle_id=True,
                state="IN_PROGRESS",
            )
            .exists()
            or archive_pinned(self.alias, row)
        ):
            return False
        artifacts.filter(pk=archive).update(
            content=b"",
            has_content=False,
            expired_at=self.current,
            has_expired_at=True,
            deleted_at=self.current,
            has_deleted_at=True,
            updated_by=self.actor,
        )
        return True

    def upload(self, row: OfflineImportUploadRow) -> bool:
        """清除超过保留期的暂存传输正文，并复核关联是否已提交，确保仍需读取的正式证据保持可用。"""
        if row.state == "COMPLETE" and not row.has_expired_at:
            return False
        self.scoped(OfflineImportUploadRow).filter(pk=row.pk).update(
            expired_at=row.expired_at if row.has_expired_at else self.current,
            has_expired_at=True,
            content=b"",
            has_content=False,
            updated_by=self.actor,
        )
        return True

    def imported(self, row: OfflineImportRow) -> bool:
        """确认同一导入批次的所有离线尝试均已完成清理后，缩减父导入记录，同时保留重放和审计内容。"""
        attempts = list(
            self.scoped(OfflineAttemptRow)
            .filter(
                import_id=row.business_id,
            )
            .values_list("facts", flat=True)
        )
        if not attempts or any(not facts.get("metadataExpiredAt") for facts in attempts):
            return False
        self.scoped(OfflineImportRow).filter(pk=row.pk).update(
            declared={
                **_retain(row.declared, _IMPORT_FACTS),
                "metadataExpiredAt": stamp(self.current),
            },
            updated_by=self.actor,
        )
        return True

    def provenance(self, row: CaseExecutionRow) -> bool:
        """在预算内核对同一执行来源的所有尝试均已清理后缩减详情，留存当前门禁需要查询的来源身份。"""
        jobs = list(
            self.scoped(JobRow)
            .filter(
                case_execution_id=row.business_id,
                has_case_execution_id=True,
            )
            .values_list("business_id", "state")[:33]
        )
        attempts = list(
            self.scoped(AttemptRow).filter(job_id__in=[identifier for identifier, _ in jobs])[:33]
        )
        offline = list(
            self.scoped(OfflineAttemptRow).filter(case_execution_id=row.business_id)[:33]
        )
        if (
            max(len(jobs), len(attempts), len(offline)) > 32
            or any(state != "FINISHED" for _, state in jobs)
            or any(not attempt.facts.get("metadataExpiredAt") for attempt in attempts)
            or any(not attempt.facts.get("metadataExpiredAt") for attempt in offline)
        ):
            return False
        self.scoped(CaseExecutionRow).filter(pk=row.pk).update(
            provenance={
                **_retain(row.provenance, _CASE_FACTS),
                "metadataExpiredAt": stamp(self.current),
            },
            updated_by=self.actor,
        )
        self.expire_run_analysis(row.run_id)
        for attempt in attempts:
            if attempt.execution_provenance is not None:
                self.scoped(AttemptRow).filter(pk=attempt.pk).update(
                    execution_provenance=_retain(attempt.execution_provenance, _ATTEMPT_PROVENANCE),
                    updated_by=self.actor,
                )
        return True

    def model(self, row: AiGenerationRow) -> bool:
        """清除到期模型输出及其关联的分析缓存，同时留存已结算用量和成本字段供当前预算及审计读取。"""
        self.scoped(AiGenerationRow).filter(pk=row.pk).update(
            data={**_retain(row.data, _MODEL_FACTS), "metadataExpiredAt": stamp(self.current)},
            updated_by=self.actor,
        )
        AgentTaskRow.objects.using(self.alias).filter(
            run_id__in=self.scoped(RunRow).values("business_id"),
            analysis_attempt_id=row.business_id,
            has_analysis_attempt_id=True,
            analysis__isnull=False,
        ).update(analysis=None, updated_by=self.actor)
        return True

    def phase(self, phase: str) -> tuple[QuerySet[Any], Callable[[Any], bool] | None]:
        """按固定维护阶段及数据库时间筛选符合保留条件的行，并沿用同一工作区和续扫游标计算处理范围。"""
        cutoff = self.current - timedelta(days=self.settings.metadata_retention_days)
        completed = self.scoped(RunRow).filter(state="FINISHED")
        if phase == "online":
            return (
                self.scoped(AttemptRow).filter(
                    phase="FINISHED",
                    has_finished_at=True,
                    finished_at_value__lt=cutoff,
                    capacity_state="RELEASED",
                ),
                None,
            )
        if phase == "offline":
            imports = self.scoped(OfflineImportRow).filter(
                created_at__lt=cutoff,
                run_id__in=completed.values("business_id"),
            )
            return (
                self.scoped(OfflineAttemptRow).filter(
                    import_id__in=imports.values("business_id"),
                ),
                self.offline,
            )
        if phase == "exports":
            cutoff = self.current - timedelta(days=self.settings.export_retention_days)
            return self.scoped(BundleRow).filter(created_at__lt=cutoff), self.export
        if phase == "uploads":
            cutoff = self.current - timedelta(days=self.settings.upload_retention_days)
            return (
                self.scoped(OfflineImportUploadRow)
                .filter(
                    expires_at__lte=self.current,
                    created_at__lt=cutoff,
                )
                .defer("content"),
                self.upload,
            )
        if phase == "imports":
            return self.scoped(OfflineImportRow).filter(created_at__lt=cutoff), self.imported
        if phase == "provenance":
            return (
                self.scoped(CaseExecutionRow).filter(
                    state="FINISHED",
                    run_id__in=completed.filter(created_at__lt=cutoff).values("business_id"),
                ),
                self.provenance,
            )
        return (
            self.scoped(AiGenerationRow).filter(
                created_at__lt=cutoff,
                status__in=["SUCCEEDED", "FAILED", "CANCELLED", "REJECTED", "REVIEWED"],
            ),
            self.model,
        )


def expire_lifecycle(
    alias: str, actor: str, settings: Settings, workspace: str, limit: int, cursor: str
) -> tuple[int, bool, str | None]:
    """按当前阶段只处理一页记录，续扫游标记住尚未处理完的尝试或下一阶段，便于后续有界请求接续。"""
    phase, separator, after = cursor.partition(":")
    if not cursor:
        phase, after = "online", ""
    if phase not in PHASES or (cursor and not separator):
        raise Problem(400, "INVALID_CURSOR", "Lifecycle cursor is invalid")
    if phase == "cache":
        count, more, last = expire_cache(alias, actor, settings, workspace, limit, after)
        return count, more, f"cache:{last}" if last else None
    batch = _Lifecycle(alias, actor, workspace, database_utc(alias), settings)
    query, apply = batch.phase(phase)
    rows = list(query.filter(business_id__gt=after).order_by("business_id")[: limit + 1])
    total, budget, last = 0, min(limit, 256) if phase == "provenance" else limit, after
    for row in rows[:limit]:
        if budget <= 0:
            return total, True, f"{phase}:{last}"
        if apply is None:
            count, partial, budget = batch.online(row, budget)
            total += count
            if partial:
                return total, True, f"{phase}:{last}"
        elif apply(row):
            budget -= 1
            total += 1
        last = row.business_id
    if len(rows) > limit:
        return total, True, f"{phase}:{last}"
    phase_index = PHASES.index(phase) + 1
    if phase_index == len(PHASES):
        return total, False, None
    return total, True, f"{PHASES[phase_index]}:"
