"""Query reports within the authorized workspace and run scope.

Online attempts and offline import facts are projected separately, preserving current authorization
gates.
"""

from dataclasses import dataclass
from typing import Any

from django.db.models import CharField, Count, Exists, OuterRef, Q, QuerySet, Subquery, Value
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Coalesce, Collate, Lower, NullIf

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
from srv.reports.services.run_diagnostics import (
    CaseDiagnosticFilters,
    diagnostic_attempts,
    failure_attempts,
    retry_recoveries,
)
from srv.resources.models import ResourceVersionRow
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
    # Compare empty values by MySQL's unpacked characters, preserving the original report filter and
    # permission semantics for string conditions.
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
    """Check the whole run's retention and record limit before reading the header or paging.

    This prevents a single-page filter from skipping expired attempts or cases.
    """
    for rows, field, maximum in ((cases, "provenance", 1000), (attempts, "facts", 2000)):
        if _retention_expired(rows, field):
            raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
        if rows.count() > maximum:
            raise Problem(409, "REPORT_LIMIT", "Run exceeds the admitted report bound")


class RunReport:
    """Use the caller-confirmed workspace and run as the query scope.

    Load corresponding detailed facts only for cases involved in the current report request.
    """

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
        """Query attempts by the current workspace and selected job business ID.

        Report attempts are bounded by both this run and the case scope.
        """
        return AttemptRow.objects.using(self.alias).filter(
            workspace_id=self.workspace.business_id, job_id__in=jobs.values("business_id")
        )

    def offline_attempts(self) -> QuerySet[OfflineAttemptRow]:
        """Filter attempts by the offline import ID linked to the current run.

        The workspace condition remains, isolating historical evidence produced by other imports.
        """
        return OfflineAttemptRow.objects.using(self.alias).filter(
            workspace_id=self.workspace.business_id,
            import_id__in=self.imports.values("business_id"),
        )

    def metadata_expired(self) -> bool:
        """Read corresponding attempt facts by run source.

        If any case provenance or attempt carries a retention-expired marker, the report counts as
        expired.
        """
        attempts = (
            self.offline_attempts()
            if self.run.source == "OFFLINE_IMPORT"
            else self.online_attempts(self.jobs)
        )
        return _retention_expired(self.cases, "provenance") or _retention_expired(attempts, "facts")

    def check_bounds(self) -> None:
        """Validate the whole run's report retention and admitted size.

        Partial diagnostics must not skip expired facts of the same run.
        """
        attempts = (
            self.offline_attempts()
            if self.run.source == "OFFLINE_IMPORT"
            else self.online_attempts(self.jobs)
        )
        _strict_report_bounds(self.cases, attempts)

    def header(self) -> dict[str, Any]:
        """Read the whole run's summary and case statistics.

        Online reports also compute gates from historical execution facts and current Runtime
        authorization.
        """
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
        """Load owning cases, initiators, and service tokens by the job IDs attempts actually reference.

        Gate checks and report grouping share them.
        """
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
        """For this report read batch, recheck current device binding and initiator permission per attempt.

        Continuous projection reuses the same authorization observation.
        """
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
        """Emit run and case IDs, states, gates, and statistics allowed for machine endpoints.

        Attempt facts and artifact details from the full report are excluded.
        """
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

    def _online_entries(
        self,
        cases: list[CaseExecutionRow],
        online: list[AttemptRow],
        by_job: dict[str, JobRow],
        gates: tuple[list[dict[str, Any]], list[dict[str, Any]]],
    ) -> dict[str, list[dict[str, Any]]]:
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
        projected: dict[str, list[dict[str, Any]]] = {case.business_id: [] for case in cases}
        for attempt, at_execution, at_read in zip(online, *gates, strict=True):
            projected[by_job[attempt.job_id].case_execution_id].append(
                online_attempt_report_entry(
                    attempt,
                    attempt.business_id,
                    at_execution,
                    at_read,
                    cleanups.get(attempt.business_id, []),
                )
            )
        return projected

    def full(self, case_ids: list[str] | None = None) -> dict[str, Any]:
        """Load the case's real online or offline attempts.

        Online evidence also links the corresponding cleanup result and current and historical gates.
        """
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
            projected = self._online_entries(cases, online, by_job, (execution, current))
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

    def case_title(self) -> Coalesce:
        """Prefer the frozen execution title, then the exact published case version."""
        published_titles = (
            ResourceVersionRow.objects.using(self.alias)
            .filter(
                workspace_id=self.workspace.business_id,
                business_id=OuterRef("published_case_version_id"),
                kind="CASE",
            )
            .annotate(title_value=KeyTextTransform.from_lookup("document_json__document__title"))
        )
        return Coalesce(
            NullIf(KeyTextTransform("title", "provenance"), Value(""), output_field=CharField()),
            Subquery(published_titles.values("title_value")[:1]),
            output_field=CharField(),
        )

    def case_page(
        self, page: Page, outcome: str | None, options: "CasePageOptions | None" = None
    ) -> dict[str, Any]:
        """Apply one filter scope before counting, paging and projecting the authorized run."""
        self.check_bounds()
        criteria = options or CasePageOptions()
        evidence = _CaseEvidence(self) if criteria.needs_evidence else None
        query = self.cases
        if criteria.case_execution_id is not None:
            query = query.filter(business_id=criteria.case_execution_id)
        if evidence is not None:
            query = evidence.filtered(query, criteria)
        if outcome is not None:
            query = query.filter(has_outcome=True, outcome_value=outcome)
        if criteria.status is not None:
            query = query.filter(
                Q(has_outcome=True, outcome_value=criteria.status)
                | Q(has_outcome=False, state=criteria.status)
            )
        if criteria.include_case_titles:
            query = query.annotate(evidence_case_title=self.case_title())
        if page.q:
            query = _search_cases(query, page.q.lower(), criteria, evidence)
        total = query.count()
        offset = (page.page - 1) * page.size
        if offset >= total:
            return page.result([], total)
        page_rows = query.order_by(*page.ordering())[offset : offset + page.size]
        if criteria.include_case_titles:
            titles = dict(page_rows.values_list("business_id", "evidence_case_title"))
            case_ids = list(titles)
        else:
            case_ids = list(page_rows.values_list("business_id", flat=True))
        by_id = {item["id"]: item for item in self.full(case_ids)["cases"]}
        items = [by_id[identifier] for identifier in case_ids]
        if criteria.include_case_titles:
            for item in items:
                item["title"] = titles[item["id"]]
        if evidence is not None:
            evidence.annotate_items(items, case_ids, criteria)
        return page.result(items, total)


@dataclass(frozen=True)
class CasePageOptions:
    """Filters and optional projections used by the report case directory."""

    case_execution_id: str | None = None
    failure_code: str | None = None
    status: str | None = None
    diagnostics: CaseDiagnosticFilters | None = None
    include_case_titles: bool = False

    @property
    def needs_evidence(self) -> bool:
        """Avoid constructing attempt queries for the ordinary case list."""
        return self.failure_code is not None or self.diagnostics is not None


class _CaseEvidence:
    """Use the same lazy attempt queries for filtering and for the returned page."""

    def __init__(self, report: RunReport) -> None:
        attempts, outcome, self.reference = diagnostic_attempts(report)
        self.failures = failure_attempts(attempts, outcome)
        self.case_failures = self.failures.filter(**{self.reference: OuterRef("business_id")})
        self.recoveries = retry_recoveries(report.cases, attempts, self.reference, outcome)

    def filtered(self, query: QuerySet[Any], criteria: CasePageOptions) -> QuerySet[Any]:
        """Combine failure and recovery predicates before paging."""
        failure_code = criteria.failure_code
        diagnostics = criteria.diagnostics
        if failure_code is not None:
            query = query.filter(Exists(self.case_failures.filter(code=failure_code)))
        if diagnostics is not None:
            if diagnostics.kinds:
                matching_kind = Q()
                if "FAILURE" in diagnostics.kinds:
                    matching_kind |= Q(Exists(self.case_failures))
                if "RETRY_RECOVERY" in diagnostics.kinds:
                    matching_kind |= Q(
                        business_id__in=Subquery(self.recoveries.order_by().values("business_id"))
                    )
                query = query.filter(matching_kind)
            if diagnostics.failure_codes:
                query = query.filter(
                    Exists(self.case_failures.filter(code__in=diagnostics.failure_codes))
                )
        return query

    def annotate_items(
        self, items: list[dict[str, Any]], case_ids: list[str], criteria: CasePageOptions
    ) -> None:
        """Restrict attempts and attach requested diagnostic facts only for this page."""
        failure_code = criteria.failure_code
        if failure_code is not None:
            matching_ids = set(
                self.failures.filter(
                    code=failure_code, **{f"{self.reference}__in": case_ids}
                ).values_list("business_id", flat=True)
            )
            for item in items:
                item["attempts"] = [
                    attempt for attempt in item["attempts"] if attempt["id"] in matching_ids
                ]
        if criteria.diagnostics is not None:
            codes_by_case: dict[str, list[str]] = {}
            for case_id, code in (
                self.failures.filter(**{f"{self.reference}__in": case_ids})
                .values_list(self.reference, "code")
                .order_by(self.reference, "code")
                .distinct()
            ):
                codes_by_case.setdefault(case_id, []).append(code)
            recovered = set(
                self.recoveries.filter(business_id__in=case_ids).values_list(
                    "business_id", flat=True
                )
            )
            for item in items:
                item["diagnostics"] = {
                    "failureCodes": codes_by_case.get(item["id"], []),
                    "retryRecovered": item["id"] in recovered,
                }


def _search_cases(
    query: QuerySet[Any], term: str, criteria: CasePageOptions, evidence: _CaseEvidence | None
) -> QuerySet[Any]:
    """Search only columns enabled for the current report projection."""
    matches_search = (
        Q(folded_id__contains=term)
        | Q(folded_case_version__contains=term)
        | Q(folded_state__contains=term)
        | Q(folded_outcome__contains=term)
    )
    if criteria.diagnostics is not None and evidence is not None:
        matches_search |= Q(
            Exists(
                evidence.case_failures.alias(folded_code=Lower("code")).filter(
                    folded_code__contains=term
                )
            )
        )
    if criteria.include_case_titles:
        query = query.alias(folded_title=Lower("evidence_case_title"))
        matches_search |= Q(folded_title__contains=term)
    return query.alias(
        folded_id=Lower("business_id"),
        folded_case_version=Lower("case_version_id"),
        folded_state=Lower("state"),
        folded_outcome=Lower("outcome_value"),
    ).filter(matches_search)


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
