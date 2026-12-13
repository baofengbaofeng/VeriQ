"""Query the run catalog and a single run in the authorized workspace.

Current execution table fields and stable paging rules are used.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from functools import reduce
from operator import or_
from typing import Any

from django.db.models import Case, CharField, F, Q, QuerySet, Value, When, Window
from django.db.models.functions import Cast, Lower, RowNumber

from srv.execution.models import CaseExecutionRow, RunRow
from srv.core.problem import Problem
from srv.execution.services.runs import (
    PENDING_RUN_LABEL,
    RUN_OUTCOME_LABELS,
    RUN_SOURCE_LABELS,
    RUN_STATE_LABELS,
    run_representation,
)
from srv.transport.pagination import Page


def _label(field: str, labels: dict[str, str], default: str | None = None) -> Lower:
    return Lower(
        Case(
            *(When(**{field: value}, then=Value(label)) for value, label in labels.items()),
            default=Value(default),
            output_field=CharField(),
        )
    )


def workspace_runs(alias: str, workspace_id: str) -> QuerySet[RunRow]:
    """Create the run queryset from the authorized workspace scope.

    Every exact read and catalog record is limited to the current space.
    """

    return RunRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_run(alias: str, workspace_id: str, run_id: str) -> RunRow:
    """Read the run by workspace and business ID in the caller's transaction.

    Run IDs from other spaces uniformly return not found.
    """
    run = workspace_runs(alias, workspace_id).filter(business_id=run_id).first()
    if run is None:
        raise Problem(404, "RUN_NOT_FOUND", "Run not found")
    return run


def get_workspace_case_execution(
    alias: str, workspace_id: str, case_execution_id: str
) -> CaseExecutionRow:
    """Locate an exact case execution in the already authorized workspace."""

    row = (
        CaseExecutionRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            business_id=case_execution_id.lower(),
        )
        .first()
    )
    if row is None:
        raise Problem(404, "CASE_EXECUTION_NOT_FOUND", "Case execution not found")
    return row


def latest_case_evidence(
    alias: str, workspace: str, versions: list[str]
) -> dict[str, dict[str, str]]:
    """Project the latest observed automated result per exact published version."""

    rows = (
        CaseExecutionRow.objects.using(alias)
        .filter(
            workspace_id=workspace,
            published_case_version_id__in=versions,
            has_published_case_version_id=True,
            has_outcome=True,
        )
        .annotate(
            position=Window(
                RowNumber(),
                partition_by=F("published_case_version_id"),
                order_by=F("id").desc(),
            )
        )
        .filter(position=1)
        .values_list("published_case_version_id", "run_id", "outcome_value")
    )
    return {version: {"id": run_id, "outcome": outcome} for version, run_id, outcome in rows}


@dataclass(frozen=True, kw_only=True)
class RunFilters:
    """Validated run list criteria shared by the employee and MCP projections."""

    order: str
    outcome: str | None
    sources: Sequence[str] = ()
    states: Sequence[str] = ()
    outcomes: Sequence[str] = ()
    start: datetime | None = None
    end: datetime | None = None


def list_workspace_runs(
    alias: str,
    workspace_id: str,
    page: Page,
    filters: RunFilters,
) -> dict[str, Any]:
    """Filter workspace runs by source, state, outcome, creation time and literal keyword.

    Count and page stably by business ID and creation time rules.
    """
    runs = workspace_runs(alias, workspace_id)
    if filters.sources:
        runs = runs.filter(source__in=filters.sources)
    if filters.states:
        runs = runs.filter(state__in=filters.states)
    if filters.outcomes:
        settled = [value for value in filters.outcomes if value != "PENDING"]
        matches = Q(has_outcome=True, outcome_value__in=settled)
        if "PENDING" in filters.outcomes:
            matches |= Q(has_outcome=False)
        runs = runs.filter(matches)
    if filters.outcome is not None:
        runs = runs.filter(has_outcome=True, outcome_value=filters.outcome)
    if filters.start is not None:
        runs = runs.filter(created_at__gte=filters.start)
    if filters.end is not None:
        runs = runs.filter(created_at__lt=filters.end)
    if page.q:
        runs = runs.alias(
            folded_id=Lower(Cast("business_id", CharField())),
            folded_source=Lower(Cast("source", CharField())),
            folded_state=Lower(Cast("state", CharField())),
            folded_outcome=Lower(Cast("outcome_value", CharField())),
            source_label=_label("source", RUN_SOURCE_LABELS),
            state_label=_label("state", RUN_STATE_LABELS),
            outcome_label=_label("outcome_value", RUN_OUTCOME_LABELS, PENDING_RUN_LABEL),
        ).filter(
            reduce(
                or_,
                (
                    Q(**{field + "__contains": page.q.lower()})
                    for field in (
                        "folded_id",
                        "folded_source",
                        "folded_state",
                        "folded_outcome",
                        "source_label",
                        "state_label",
                        "outcome_label",
                    )
                ),
            )
        )
    ordering = (
        ("-created_at", "-business_id") if filters.order == "CREATED_DESC" else ("business_id",)
    )
    total = runs.count()
    offset = (page.page - 1) * page.size
    rows = (
        runs.order_by(*page.ordering(*ordering))[offset : offset + page.size]
        if offset < total
        else ()
    )
    return page.result([run_representation(row.business_id, row) for row in rows], total)
