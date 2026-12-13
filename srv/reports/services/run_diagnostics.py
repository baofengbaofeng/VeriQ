"""Query retained failure groups and failed attempts recovered by a retry."""

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from django.db.models import (
    Case,
    CharField,
    Count,
    Exists,
    F,
    OuterRef,
    QuerySet,
    Subquery,
    Value,
    When,
)
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Collate, Lower

from srv.core.contracts import _schema
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.reports.services.run_report_orm import RunReport

DIAGNOSTIC_ITEM_KINDS = {"FAILURE", "RETRY_RECOVERY"}
DIAGNOSTIC_KINDS = DIAGNOSTIC_ITEM_KINDS | {"ALL"}
_FAILURES = ("FAILED", "ERROR")
_ERROR_CODES = _schema()["$defs"]["ProtectedExecutionErrorCode"]["enum"]
FAILURE_CODES = set(_ERROR_CODES) | set(_FAILURES)


@dataclass(frozen=True)
class CaseDiagnosticFilters:
    """Diagnostic kinds and failure codes requested for a case page."""

    kinds: tuple[str, ...] = ()
    failure_codes: tuple[str, ...] = ()


def failure_attempts(attempts: QuerySet[Any], outcome: str) -> QuerySet[Any]:
    """Apply the same protected code or outcome fallback to groups and their member attempts."""
    code = Collate(Cast(KeyTextTransform("errorCode", "facts"), CharField()), "utf8mb4_bin")
    return (
        attempts.filter(**{outcome + "__in": _FAILURES})
        .alias(protected_code=code)
        .annotate(
            code=Case(
                When(protected_code__in=_ERROR_CODES, then=F("protected_code")), default=F(outcome)
            ),
        )
    )


def _failures(attempts: QuerySet[Any], outcome: str, search: str) -> QuerySet[Any, dict[str, Any]]:
    groups = failure_attempts(attempts, outcome)
    if search:
        groups = groups.alias(search_code=Lower("code")).filter(
            search_code__contains=search.lower()
        )
    return (
        groups.values("code")
        .annotate(occurrences=Count("id"), kind=Value("FAILURE"))
        .order_by("-occurrences", "code")
    )


def retry_recoveries(
    cases: QuerySet[Any], attempts: QuerySet[Any], reference: str, outcome: str
) -> QuerySet[Any]:
    """Use the same recovery criteria for grouped diagnostics and the report case table."""
    case_attempts = attempts.filter(**{reference: OuterRef("business_id")})
    first = case_attempts.order_by("attempt_no", "id").values(outcome)[:1]
    counts = case_attempts.order_by().values(reference).annotate(total=Count("id")).values("total")
    return (
        cases.filter(has_outcome=True, outcome_value="UNSTABLE")
        .annotate(first_outcome=Subquery(first), attempt_count=Subquery(counts))
        .filter(first_outcome__in=_FAILURES, attempt_count__gt=1)
        .filter(Exists(case_attempts.filter(attempt_no__gt=1, **{outcome: "PASSED"})))
    )


def diagnostic_attempts(report: "RunReport") -> tuple[QuerySet[Any], str, str]:
    """Reuse both report sources and their case references for the table and its failure drill-down."""
    if report.run.source == "OFFLINE_IMPORT":
        return report.offline_attempts(), "outcome", "case_execution_id"
    jobs = report.jobs.filter(has_case_execution_id=True, business_id=OuterRef("job_id"))
    attempts = (
        report.online_attempts(report.jobs)
        .filter(has_outcome=True)
        .annotate(related_case=Subquery(jobs.values("case_execution_id")[:1]))
    )
    return attempts, "outcome_value", "related_case"


def diagnostics_page(report: "RunReport", kind: str, page: Page) -> dict[str, Any]:
    """Page the selected diagnostic categories under the same scoped report snapshot."""
    report.check_bounds()
    attempts, outcome, reference = diagnostic_attempts(report)

    categories = []
    if kind in {"FAILURE", "ALL"}:
        categories.append(_failures(attempts, outcome, page.q))
    if kind in {"RETRY_RECOVERY", "ALL"}:
        cases = report.cases
        if page.q:
            cases = cases.alias(case_key=Lower("business_id")).filter(
                case_key__contains=page.q.lower()
            )
        categories.append(
            retry_recoveries(cases, attempts, reference, outcome)
            .order_by("business_id")
            .values(
                kind=Value("RETRY_RECOVERY"),
                caseExecutionId=F("business_id"),
                firstOutcome=F("first_outcome"),
                attemptCount=F("attempt_count"),
            )
        )

    # Count both filtered categories, fetching only their overlap with the requested page.
    items: list[dict[str, Any]] = []
    offset = (page.page - 1) * page.size
    total = 0
    for rows in categories:
        count = rows.count()
        total += count
        remaining = page.size - len(items)
        if remaining and offset < count:
            items.extend(rows[offset : offset + remaining])
        offset = max(0, offset - count)
    return page.result(items, total)
