"""Summarize quality facts in one authorized workspace and UTC snapshot."""

from calendar import monthrange
from datetime import datetime, time, timedelta
from typing import Any

from django.db.models import Count, Exists, OuterRef, Q, Subquery
from django.db.models.functions import TruncDate, TruncHour, TruncMonth

from srv.core.clock import stamp
from srv.execution.services.run_queries_orm import workspace_runs
from srv.persistence.django_orm import database_utc
from srv.quality.models import ManualExecutionRow, TestDefectRow
from srv.resources.models import RequirementCaseLinkRow, RequirementDocumentRow

DASHBOARD_WINDOWS = (7, 30, 90)
DEFAULT_DASHBOARD_DAYS = 30
DASHBOARD_PERIODS = frozenset(("ALL", "12M", "30D", "7D", "24H"))


def _requirement_coverage(alias: str, workspace_id: str) -> dict[str, int]:
    documents = RequirementDocumentRow.objects.using(alias).filter(
        workspace_id=workspace_id, deleted=False
    )
    newest = documents.filter(key=OuterRef("key")).order_by("-revision").values("id")[:1]
    linked = RequirementCaseLinkRow.objects.using(alias).filter(
        workspace_id=workspace_id, deleted=False, document_id=OuterRef("business_id")
    )
    return documents.filter(id=Subquery(newest)).aggregate(
        total=Count("id"), linked=Count("id", filter=Exists(linked))
    )


def _period_start(current: datetime, period: str) -> datetime | None:
    if period == "ALL":
        return None
    if period == "12M":
        year = current.year - 1
        return current.replace(year=year, day=min(current.day, monthrange(year, current.month)[1]))
    return current - timedelta(days={"30D": 30, "7D": 7, "24H": 1}[period])


def _bucket_start(value: datetime, grain: str) -> datetime:
    if grain == "hour":
        return value.replace(minute=0, second=0, microsecond=0)
    if grain == "month":
        return datetime(value.year, value.month, 1)
    return datetime.combine(value.date(), time())


def _next_bucket(value: datetime, grain: str) -> datetime:
    if grain == "month":
        return datetime(value.year + (value.month == 12), value.month % 12 + 1, 1)
    return value + (timedelta(hours=1) if grain == "hour" else timedelta(days=1))


def _window(start: datetime | None, current: datetime) -> dict[str, datetime]:
    bounds = {"created_at__lte": current}
    if start is not None:
        bounds["created_at__gte"] = start
    return bounds


def _run_buckets(
    alias: str, workspace_id: str, window: dict[str, datetime], grain: str
) -> tuple[dict[str, int], dict[datetime, dict[str, int]]]:
    trunc = {"day": TruncDate, "hour": TruncHour, "month": TruncMonth}[grain]
    runs = (
        workspace_runs(alias, workspace_id)
        .filter(**window)
        .exclude(Q(source="OFFLINE_IMPORT") | Q(trigger_kind="DEBUG"))
        .annotate(bucket=trunc("created_at"))
        .values("bucket")
        .annotate(
            runs=Count("id"),
            finished=Count("id", filter=Q(state="FINISHED")),
            passed=Count("id", filter=Q(has_outcome=True, outcome_value="PASSED")),
            failed=Count("id", filter=Q(has_outcome=True, outcome_value__in=("FAILED", "ERROR"))),
            unstable=Count("id", filter=Q(has_outcome=True, outcome_value="UNSTABLE")),
        )
        .order_by("bucket")
    )
    run_counts = {"total": 0, "finished": 0, "passed": 0, "failed": 0, "unstable": 0}
    empty_day = {"runs": 0, "passed": 0, "failed": 0, "unstable": 0}
    by_bucket = {}
    for row in runs:
        run_counts["total"] += row["runs"]
        for metric in ("finished", "passed", "failed", "unstable"):
            run_counts[metric] += row[metric]
        bucket = datetime.combine(row["bucket"], time()) if grain == "day" else row["bucket"]
        by_bucket[bucket] = {metric: row[metric] for metric in empty_day}
    return run_counts, by_bucket


def _run_trend(
    start: datetime | None,
    current: datetime,
    grain: str,
    by_bucket: dict[datetime, dict[str, int]],
    *,
    exact: bool = False,
) -> list[dict[str, Any]]:
    bucket = _bucket_start(start, grain) if start is not None else next(iter(by_bucket), None)
    trend = []
    empty_bucket = {"runs": 0, "passed": 0, "failed": 0, "unstable": 0}
    while bucket is not None and bucket <= current:
        point = {"day": bucket.date().isoformat(), **by_bucket.get(bucket, empty_bucket)}
        if exact:
            point["at"] = stamp(bucket)
        trend.append(point)
        bucket = _next_bucket(bucket, grain)
    return trend


def quality_dashboard(
    alias: str, workspace_id: str, days: int, *, period: str | None = None
) -> dict[str, Any]:
    """Count official runs and quality work in a UTC snapshot using the requested window."""
    current = database_utc(alias)
    start_day = current.date() - timedelta(days=days - 1)
    legacy_start = datetime.combine(start_day, time())
    start = _period_start(current, period) if period else legacy_start
    grain = "hour" if period == "24H" else "month" if period in {"ALL", "12M"} else "day"
    window = _window(start, current)
    run_counts, by_bucket = _run_buckets(alias, workspace_id, window, grain)
    legacy_buckets = (
        _run_buckets(alias, workspace_id, _window(legacy_start, current), "day")[1]
        if period
        else by_bucket
    )
    manual = ManualExecutionRow.objects.using(alias).filter(
        workspace_id=workspace_id, deleted=False, **window
    )
    defects = TestDefectRow.objects.using(alias).filter(
        workspace_id=workspace_id, deleted=False, **window
    )
    result = {
        "days": days,
        "startDay": start_day.isoformat(),
        "asOf": stamp(current),
        "runs": run_counts,
        "manual": manual.aggregate(
            total=Count("id"),
            passed=Count("id", filter=Q(state="PASSED")),
            failed=Count("id", filter=Q(state="FAILED")),
            blocked=Count("id", filter=Q(state="BLOCKED")),
        ),
        "defects": defects.aggregate(
            total=Count("id"),
            open=Count("id", filter=Q(state="OPEN")),
            inProgress=Count("id", filter=Q(state="IN_PROGRESS")),
            readyForRetest=Count("id", filter=Q(state="READY_FOR_RETEST")),
            closed=Count("id", filter=Q(state="CLOSED")),
        ),
        "requirements": _requirement_coverage(alias, workspace_id),
        "trend": _run_trend(legacy_start, current, "day", legacy_buckets),
    }
    if period:
        result["period"] = period
        result["periodTrend"] = _run_trend(start, current, grain, by_bucket, exact=True)
        if start is not None:
            result["startAt"] = stamp(start)
    return result
