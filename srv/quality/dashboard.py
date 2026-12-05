"""Summarize quality facts in one authorized workspace and UTC snapshot."""

from datetime import datetime, time, timedelta
from typing import Any

from django.db.models import Count, Exists, OuterRef, Q, Subquery
from django.db.models.functions import TruncDate

from srv.core.clock import stamp
from srv.execution.services.run_queries_orm import workspace_runs
from srv.persistence.django_orm import database_utc
from srv.quality.models import ManualExecutionRow, TestDefectRow
from srv.resources.models import RequirementCaseLinkRow, RequirementDocumentRow

DASHBOARD_WINDOWS = (7, 30, 90)
DEFAULT_DASHBOARD_DAYS = 30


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


def quality_dashboard(alias: str, workspace_id: str, days: int) -> dict[str, Any]:
    """Count official run records and quality work created in the selected UTC days."""
    current = database_utc(alias)
    start_day = current.date() - timedelta(days=days - 1)
    window = {"created_at__gte": datetime.combine(start_day, time()), "created_at__lte": current}
    runs = (
        workspace_runs(alias, workspace_id)
        .filter(**window)
        .exclude(Q(source="OFFLINE_IMPORT") | Q(trigger_kind="DEBUG"))
        .annotate(day=TruncDate("created_at"))
        .values("day")
        .annotate(
            runs=Count("id"),
            finished=Count("id", filter=Q(state="FINISHED")),
            passed=Count("id", filter=Q(has_outcome=True, outcome_value="PASSED")),
            failed=Count("id", filter=Q(has_outcome=True, outcome_value__in=("FAILED", "ERROR"))),
            unstable=Count("id", filter=Q(has_outcome=True, outcome_value="UNSTABLE")),
        )
        .order_by("day")
    )
    run_counts = {"total": 0, "finished": 0, "passed": 0, "failed": 0, "unstable": 0}
    empty_day = {"runs": 0, "passed": 0, "failed": 0, "unstable": 0}
    by_day = {}
    for row in runs:
        run_counts["total"] += row["runs"]
        for metric in ("finished", "passed", "failed", "unstable"):
            run_counts[metric] += row[metric]
        by_day[row["day"]] = {metric: row[metric] for metric in empty_day}
    trend = [
        {"day": day.isoformat(), **by_day.get(day, empty_day)}
        for day in (start_day + timedelta(days=offset) for offset in range(days))
    ]
    manual = ManualExecutionRow.objects.using(alias).filter(
        workspace_id=workspace_id, deleted=False, **window
    )
    defects = TestDefectRow.objects.using(alias).filter(
        workspace_id=workspace_id, deleted=False, **window
    )
    return {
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
        "trend": trend,
    }
