"""Query retained failure groups and failed attempts recovered by a retry."""

from typing import TYPE_CHECKING, Any

from django.db.models import Case, CharField, Count, Exists, F, OuterRef, QuerySet, Subquery, When
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Collate, Lower

from srv.core.contracts import _schema
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.reports.services.run_report_orm import RunReport

DIAGNOSTIC_KINDS = {"FAILURE", "RETRY_RECOVERY"}
_FAILURES = ("FAILED", "ERROR")
_ERROR_CODES = _schema()["$defs"]["ProtectedExecutionErrorCode"]["enum"]


def _page(rows: QuerySet[Any], page: Page) -> tuple[QuerySet[Any], int]:
    total = rows.count()
    offset = (page.page - 1) * page.size
    return (rows[offset : offset + page.size] if offset < total else rows.none()), total


def _failures(attempts: QuerySet[Any], outcome: str, page: Page) -> dict[str, Any]:
    code = Collate(Cast(KeyTextTransform("errorCode", "facts"), CharField()), "utf8mb4_bin")
    groups = (
        attempts.filter(**{outcome + "__in": _FAILURES})
        .alias(protected_code=code)
        .annotate(
            code=Case(
                When(protected_code__in=_ERROR_CODES, then=F("protected_code")), default=F(outcome)
            ),
        )
    )
    if page.q:
        groups = groups.alias(search_code=Lower("code")).filter(
            search_code__contains=page.q.lower()
        )
    rows, total = _page(
        groups.values("code").annotate(occurrences=Count("id")).order_by("-occurrences", "code"),
        page,
    )
    return page.result([{"kind": "FAILURE", **row} for row in rows], total)


def _recoveries(
    report: "RunReport", attempts: QuerySet[Any], reference: str, outcome: str, page: Page
) -> dict[str, Any]:
    cases = report.cases.filter(has_outcome=True, outcome_value="UNSTABLE")
    if page.q:
        cases = cases.alias(case_key=Lower("business_id")).filter(case_key__contains=page.q.lower())
    case_attempts = attempts.filter(**{reference: OuterRef("business_id")})
    first = case_attempts.order_by("attempt_no", "id").values(outcome)[:1]
    counts = case_attempts.order_by().values(reference).annotate(total=Count("id")).values("total")
    cases = (
        cases.annotate(first_outcome=Subquery(first), attempt_count=Subquery(counts))
        .filter(first_outcome__in=_FAILURES, attempt_count__gt=1)
        .filter(Exists(case_attempts.filter(attempt_no__gt=1, **{outcome: "PASSED"})))
        .order_by("business_id")
    )
    rows, total = _page(cases.values_list("business_id", "first_outcome", "attempt_count"), page)
    return page.result(
        [
            {
                "kind": "RETRY_RECOVERY",
                "caseExecutionId": identifier,
                "firstOutcome": first,
                "attemptCount": count,
            }
            for identifier, first, count in rows
        ],
        total,
    )


def diagnostics_page(report: "RunReport", kind: str, page: Page) -> dict[str, Any]:
    """Apply the existing report scope and whole-run retention checks before paging."""
    report.check_bounds()
    if report.run.source == "OFFLINE_IMPORT":
        attempts = report.offline_attempts()
        if kind == "FAILURE":
            return _failures(attempts, "outcome", page)
        return _recoveries(report, attempts, "case_execution_id", "outcome", page)

    online = report.online_attempts(report.jobs).filter(has_outcome=True)
    if kind == "FAILURE":
        return _failures(online, "outcome_value", page)
    jobs = report.jobs.filter(has_case_execution_id=True)
    with_case = online.annotate(
        related_case=Subquery(
            jobs.filter(business_id=OuterRef("job_id")).values("case_execution_id")[:1]
        )
    )
    return _recoveries(report, with_case, "related_case", "outcome_value", page)
