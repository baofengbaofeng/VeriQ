"""在已授权的工作区和运行范围内查询报告，分别投影在线尝试与离线导入事实，并保留当前授权门禁。"""

from typing import Any

from django.db.models import CharField, Count, OuterRef, Q, QuerySet, Subquery
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Collate, Lower

from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.execution.services.attempt_access_orm import require_native_requester
from srv.execution.services.evidence_gate import (
    ReportAuthorities,
    RuntimeAuthority,
    current_gate,
    gate,
)
from srv.execution.services.runs import run_representation
from srv.reports.models import OfflineAttemptRow, OfflineImportRow
from srv.reports.services.report import (
    OFFLINE_GATE,
    case_report_entry,
    combined_gate,
    offline_attempt_report_entry,
    online_attempt_report_entry,
)
from srv.transport.pagination import Page
from srv.workspaces.models import WorkspaceRow


def _runtime_authorities(
    alias: str,
    workspace: WorkspaceRow,
    run: RunRow,
    jobs: dict[str, JobRow],
    attempts: list[tuple[str, str]],
) -> ReportAuthorities:
    bindings = {
        row.runtime_id: row
        for row in RuntimeBindingRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            runtime_id__in={runtime_id for _, runtime_id in attempts},
        )
        .select_related("runtime")
    }
    cache: dict[tuple[str, str, str], RuntimeAuthority] = {}
    authorities = {}
    for job_id, runtime_id in attempts:
        job = jobs[job_id]
        key = (job.initiator_user_id, job.requester_service_token_id, runtime_id)
        if key not in cache:
            binding = bindings.get(runtime_id)
            current = False
            if binding is not None and binding.active and binding.runtime.trust_status == "MANAGED":
                try:
                    require_native_requester(alias, workspace, job, binding, run)
                    current = True
                except Problem:
                    current = False
            cache[key] = RuntimeAuthority(
                current, binding is not None and binding.allow_credential_delivery
            )
        authorities[(job_id, runtime_id)] = cache[key]
    return authorities


def _retention_expired(rows: QuerySet[Any], field: str) -> bool:
    # 按 MySQL 解包后的字符比较空值，使字符串条件保留原有报告筛选与权限语义。
    marker = Collate(Cast(KeyTextTransform("metadataExpiredAt", field), CharField()), "utf8mb4_bin")
    return (
        rows.alias(retention=marker)
        .filter(retention__isnull=False)
        .exclude(retention__in=["", "null"])
        .exists()
    )


def _strict_report_bounds(
    cases: QuerySet[CaseExecutionRow], attempts: QuerySet[AttemptRow] | QuerySet[OfflineAttemptRow]
) -> None:
    """在读取报告头或分页前检查整次运行的保留期与记录上限，避免单页筛选跳过已过期的尝试或用例。"""
    for rows, field, maximum in ((cases, "provenance", 1000), (attempts, "facts", 2000)):
        if _retention_expired(rows, field):
            raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
        if rows.count() > maximum:
            raise Problem(409, "REPORT_LIMIT", "Run exceeds the admitted report bound")


class RunReport:
    """以调用方确认的工作区和运行作为查询范围，仅对当前报告请求涉及的用例装载相应详细事实。"""

    def __init__(self, alias: str, workspace: WorkspaceRow, run: RunRow) -> None:
        self.workspace = workspace
        self.run = run
        self.alias = alias
        self.authorities: ReportAuthorities | None = None
        self.cases = CaseExecutionRow.objects.using(self.alias).filter(
            workspace_id=workspace.business_id, run_id=run.business_id
        )
        self.jobs = JobRow.objects.using(self.alias).filter(
            workspace_id=workspace.business_id, has_run_id=True, run_id=run.business_id, kind="TEST"
        )
        self.imports = OfflineImportRow.objects.using(self.alias).filter(
            workspace_id=workspace.business_id, run_id=run.business_id
        )

    def online_attempts(self, jobs: QuerySet[JobRow]) -> QuerySet[AttemptRow]:
        """通过当前工作区与已选择作业的业务编号查询尝试，使报告尝试受本次运行和用例范围共同约束。"""
        return AttemptRow.objects.using(self.alias).filter(
            workspace_id=self.workspace.business_id, job_id__in=jobs.values("business_id")
        )

    def offline_attempts(self) -> QuerySet[OfflineAttemptRow]:
        """以当前运行关联的离线导入编号筛选尝试，并保留工作区条件，隔离其他导入产生的历史证据。"""
        return OfflineAttemptRow.objects.using(self.alias).filter(
            workspace_id=self.workspace.business_id,
            import_id__in=self.imports.values("business_id"),
        )

    def metadata_expired(self) -> bool:
        """根据运行来源读取相应尝试事实，任一用例溯源或尝试带有保留期过期标记时即将报告视为过期。"""
        attempts = (
            self.offline_attempts()
            if self.run.source == "OFFLINE_IMPORT"
            else self.online_attempts(self.jobs)
        )
        return _retention_expired(self.cases, "provenance") or _retention_expired(attempts, "facts")

    def check_bounds(self) -> None:
        """校验整次运行的报告保留期和准入规模，防止局部诊断跳过同一运行的过期事实。"""
        attempts = (
            self.offline_attempts()
            if self.run.source == "OFFLINE_IMPORT"
            else self.online_attempts(self.jobs)
        )
        _strict_report_bounds(self.cases, attempts)

    def header(self) -> dict[str, Any]:
        """读取整次运行的摘要与用例统计，在线报告同时根据历史执行事实和当前 Runtime 授权计算门禁。"""
        offline = self.run.source == "OFFLINE_IMPORT"
        attempts: QuerySet[AttemptRow] | QuerySet[OfflineAttemptRow]
        attempts = self.offline_attempts() if offline else self.online_attempts(self.jobs)
        _strict_report_bounds(self.cases, attempts)
        count = self.cases.aggregate(
            caseCount=Count("id"), finished=Count("id", filter=Q(state="FINISHED"))
        )
        outcome = "outcome" if offline else "outcome_value"
        case_reference = "case_execution_id"
        if offline:
            execution_gate = current_gate_summary = OFFLINE_GATE
        else:
            records = list(
                self.online_attempts(self.jobs).only(
                    "job_id", "runtime_id", "outcome_value", "has_outcome", "execution_provenance"
                )
            )
            execution, current = self._gates(
                self.attempt_jobs({row.job_id for row in records}), records
            )
            execution_gate = combined_gate(self.run, execution)
            current_gate_summary = combined_gate(self.run, current)
            attempts = attempts.annotate(
                report_case=Subquery(
                    self.jobs.filter(business_id=OuterRef("job_id")).values("case_execution_id")[:1]
                )
            )
            case_reference = "report_case"
        statistics = attempts.aggregate(
            firstPassCount=Count(
                case_reference, filter=Q(attempt_no=1, **{outcome: "PASSED"}), distinct=True
            ),
            retryPassCount=Count(
                case_reference, filter=Q(attempt_no=2, **{outcome: "PASSED"}), distinct=True
            ),
            infrastructureErrorCount=Count("id", filter=Q(**{outcome: "ERROR"})),
        )
        return {
            "run": run_representation(self.run.business_id, self.run),
            "gateAtExecution": execution_gate,
            "gateNow": current_gate_summary,
            "finishedCaseCount": count["finished"],
            "statistics": {"caseCount": count["caseCount"], **statistics},
        }

    def attempt_jobs(self, job_ids: set[str]) -> dict[str, JobRow]:
        """按尝试实际引用的作业编号装载归属用例、发起人及服务令牌，供门禁校验和报告分组共用。"""
        return {
            job.business_id: job
            for job in self.jobs.filter(business_id__in=job_ids).only(
                "business_id",
                "kind",
                "case_execution_id",
                "initiator_user_id",
                "requester_service_token_id",
                "has_requester_service_token_id",
            )
        }

    def observe_authorities(self, attempts: list[tuple[str, str]]) -> ReportAuthorities:
        """为此报告读取批次复核尝试对应的当前设备绑定和发起人权限，使连续投影复用同一份授权观察。"""
        self.authorities = _runtime_authorities(
            self.alias,
            self.workspace,
            self.run,
            self.attempt_jobs({job_id for job_id, _ in attempts}),
            attempts,
        )
        return self.authorities

    def _gates(
        self, jobs: dict[str, JobRow], attempts: list[AttemptRow]
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        authorities = self.authorities
        if authorities is None:
            authorities = _runtime_authorities(
                self.alias,
                self.workspace,
                self.run,
                jobs,
                [(row.job_id, row.runtime_id) for row in attempts],
            )
        return (
            [gate(row.outcome, row.execution_provenance) for row in attempts],
            [current_gate(row, authorities[(row.job_id, row.runtime_id)]) for row in attempts],
        )

    def _case_rows(self, case_ids: list[str] | None) -> QuerySet[CaseExecutionRow]:
        rows = self.cases.order_by("business_id")
        return rows if case_ids is None else rows.filter(business_id__in=case_ids)

    def _load_offline(
        self, case_ids: list[str] | None
    ) -> tuple[list[CaseExecutionRow], list[OfflineAttemptRow], OfflineImportRow]:
        imported = self.imports.get()
        cases = list(self._case_rows(case_ids))
        rows = self.offline_attempts().filter(import_id=imported.business_id)
        if case_ids is not None:
            rows = rows.filter(case_execution_id__in=case_ids)
        attempts = list(rows)
        _check_loaded_retention(cases, attempts)
        return cases, attempts, imported

    def _load_online(
        self, case_ids: list[str] | None
    ) -> tuple[list[CaseExecutionRow], list[AttemptRow], dict[str, JobRow]]:
        cases = list(self._case_rows(case_ids)[:1001])
        jobs = self.jobs if case_ids is None else self.jobs.filter(case_execution_id__in=case_ids)
        attempts = list(self.online_attempts(jobs).order_by("business_id")[:2001])
        _check_loaded_retention(cases, attempts)
        if len(cases) > 1000 or len(attempts) > 2000:
            raise Problem(409, "REPORT_LIMIT", "Run exceeds the admitted report bound")
        return cases, attempts, self.attempt_jobs({row.job_id for row in attempts})

    def safe_summary(self) -> dict[str, Any]:
        """输出机器接口允许的运行与用例标识、状态、门禁和统计，排除完整报告中的尝试事实与制品详情。"""
        facts: list[tuple[str, int, str | None]]
        if self.run.source == "OFFLINE_IMPORT":
            cases, offline, _ = self._load_offline(None)
            facts = [(row.case_execution_id, row.attempt_no, row.outcome) for row in offline]
            gate_passed = False
        else:
            cases, online, by_job = self._load_online(None)
            facts = [
                (by_job[row.job_id].case_execution_id, row.attempt_no, row.outcome)
                for row in online
            ]
            active = self._gates(by_job, online)[1] if self.run.outcome == "PASSED" else []
            gate_passed = bool(active) and all(result["passed"] for result in active)
        return {
            "run": run_representation(self.run.business_id, self.run),
            "cases": [
                {"id": case.business_id, "state": case.state, "outcome": case.outcome}
                for case in cases
            ],
            "gatePassed": gate_passed,
            "statistics": {
                "caseCount": len(cases),
                "firstPassCount": _pass_count(facts, 1),
                "retryPassCount": _pass_count(facts, 2),
                "infrastructureErrorCount": sum(outcome == "ERROR" for _, _, outcome in facts),
            },
        }

    def full(self, case_ids: list[str] | None = None) -> dict[str, Any]:
        """对指定用例装载其真实在线或离线尝试，在线证据同时关联对应的清理结果及当前与历史门禁。"""
        if self.run.source == "OFFLINE_IMPORT":
            cases, offline, imported = self._load_offline(case_ids)
            projected: dict[str, list[dict[str, Any]]] = {case.business_id: [] for case in cases}
            for offline_attempt in offline:
                projected[offline_attempt.case_execution_id].append(
                    offline_attempt_report_entry(
                        offline_attempt, offline_attempt.business_id, imported
                    )
                )
            execution_gate = current_gate_summary = OFFLINE_GATE
            errors = sum(attempt.outcome == "ERROR" for attempt in offline)
        else:
            cases, online, by_job = self._load_online(case_ids)
            execution, current = self._gates(by_job, online)
            cleanups: dict[str, list[dict[str, Any]]] = {}
            for job in (
                JobRow.objects.using(self.alias)
                .filter(
                    workspace_id=self.workspace.business_id,
                    kind="CLEANUP",
                    has_origin_attempt_id=True,
                    origin_attempt_id__in=[row.business_id for row in online],
                )
                .only("business_id", "origin_attempt_id", "state", "has_outcome", "outcome_value")
            ):
                cleanups.setdefault(job.origin_attempt_id, []).append(
                    {"id": job.business_id, "state": job.state, "outcome": job.outcome}
                )
            projected = {case.business_id: [] for case in cases}
            for attempt, at_execution, at_read in zip(online, execution, current, strict=True):
                projected[by_job[attempt.job_id].case_execution_id].append(
                    online_attempt_report_entry(
                        attempt,
                        attempt.business_id,
                        at_execution,
                        at_read,
                        cleanups.get(attempt.business_id, []),
                    )
                )
            execution_gate = combined_gate(self.run, execution)
            current_gate_summary = combined_gate(self.run, current)
            errors = sum(attempt.outcome == "ERROR" for attempt in online)
        return {
            "run": run_representation(self.run.business_id, self.run),
            "cases": [
                case_report_entry(case, case.business_id, projected[case.business_id])
                for case in cases
            ],
            "gateAtExecution": execution_gate,
            "gateNow": current_gate_summary,
            "statistics": {
                "caseCount": len(cases),
                "firstPassCount": _passed_count(projected, 1),
                "retryPassCount": _passed_count(projected, 2),
                "infrastructureErrorCount": errors,
            },
        }

    def case_page(self, page: Page, outcome: str | None) -> dict[str, Any]:
        """先在限定运行内检查保留和规模，再按条件筛选并稳定分页，采用同一匹配集计算总数与本页详情。"""
        self.check_bounds()
        query = self.cases
        if outcome is not None:
            query = query.filter(has_outcome=True, outcome_value=outcome)
        if page.q:
            term = page.q.lower()
            query = query.alias(
                folded_id=Lower("business_id"),
                folded_case_version=Lower("case_version_id"),
                folded_state=Lower("state"),
                folded_outcome=Lower("outcome_value"),
            ).filter(
                Q(folded_id__contains=term)
                | Q(folded_case_version__contains=term)
                | Q(folded_state__contains=term)
                | Q(folded_outcome__contains=term)
            )
        total = query.count()
        offset = (page.page - 1) * page.size
        if offset >= total:
            return page.result([], total)
        case_ids = list(
            query.order_by("business_id").values_list("business_id", flat=True)[
                offset : offset + page.size
            ]
        )
        return page.result(self.full(case_ids)["cases"], total)


def _check_loaded_retention(
    cases: list[CaseExecutionRow], attempts: list[AttemptRow] | list[OfflineAttemptRow]
) -> None:
    if any(case.provenance.get("metadataExpiredAt") for case in cases) or any(
        attempt.facts.get("metadataExpiredAt") for attempt in attempts
    ):
        raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")


def _passed_count(projected: dict[str, list[dict[str, Any]]], number: int) -> int:
    return sum(
        any(row["attemptNo"] == number and row["outcome"] == "PASSED" for row in attempts)
        for attempts in projected.values()
    )


def _pass_count(facts: list[tuple[str, int, str | None]], number: int) -> int:
    return len(
        {
            case_id
            for case_id, attempt, outcome in facts
            if attempt == number and outcome == "PASSED"
        }
    )
