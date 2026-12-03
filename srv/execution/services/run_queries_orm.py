"""在已授权工作区查询运行目录和单个运行，使用现行执行表字段及稳定分页规则。"""

from __future__ import annotations

from functools import reduce
from operator import or_
from typing import TYPE_CHECKING, Any

from django.db.models import Case, CharField, Q, QuerySet, Value, When
from django.db.models.functions import Cast, Lower

from srv.core.problem import Problem
from srv.execution.services.runs import (
    PENDING_RUN_LABEL,
    RUN_OUTCOME_LABELS,
    RUN_SOURCE_LABELS,
    RUN_STATE_LABELS,
    run_representation,
)
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.execution.models import RunRow


def _label(field: str, labels: dict[str, str], default: str | None = None) -> Lower:
    return Lower(
        Case(
            *(When(**{field: value}, then=Value(label)) for value, label in labels.items()),
            default=Value(default),
            output_field=CharField(),
        )
    )


def workspace_runs(alias: str, workspace_id: str) -> QuerySet[RunRow]:
    """从已获授权的工作区范围创建运行查询集，精确读取及目录的每条记录都受当前空间限制。"""
    from srv.execution.models import RunRow

    return RunRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_run(alias: str, workspace_id: str, run_id: str) -> RunRow:
    """在调用方事务内按工作区和业务编号读取运行，跨空间的运行编号统一返回未找到。"""
    run = workspace_runs(alias, workspace_id).filter(business_id=run_id).first()
    if run is None:
        raise Problem(404, "RUN_NOT_FOUND", "Run not found")
    return run


def list_workspace_runs(
    alias: str, workspace_id: str, page: Page, *, order: str, outcome: str | None
) -> dict[str, Any]:
    """在当前工作区按实际结论和字面关键词搜索运行，按业务编号与创建时间规则稳定计数和取页。"""
    runs = workspace_runs(alias, workspace_id)
    if outcome is not None:
        runs = runs.filter(has_outcome=True, outcome_value=outcome)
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
    ordering = ("-created_at", "-business_id") if order == "CREATED_DESC" else ("business_id",)
    total = runs.count()
    offset = (page.page - 1) * page.size
    rows = runs.order_by(*ordering)[offset : offset + page.size] if offset < total else ()
    return page.result([run_representation(row.business_id, row) for row in rows], total)
