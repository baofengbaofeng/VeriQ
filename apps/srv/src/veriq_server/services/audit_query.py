"""按当前授权范围对审计事件统一筛选、分页和计算每日计数。"""

from datetime import datetime, time, timedelta
from typing import Any

from sqlalchemy import case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..audit_contract import DOMAIN_FAILURE_ACTIONS, HTTP_SOURCES, AuditFilters
from ..db import AuditLog
from ..pagination import Page
from ..service import now, stamp

_http_matches = [(AuditLog.action.like(f"http.{source}.%"), source) for source in HTTP_SOURCES]
_mcp = AuditLog.action.like("mcp.___.call.%")
_desktop = AuditLog.action.like("desktop.___.%")
_ui = AuditLog.action.like("ui.___.%")
_cli = AuditLog.action.like("cli.___.run.%")
_source = case(
    *_http_matches, (_mcp, "mcp"), (_desktop, "desktop"), (_cli, "cli"), (_ui, "ui"), else_="domain"
)
_status = case(
    (
        _mcp | _desktop | _cli | _ui,
        func.substring_index(func.substring_index(AuditLog.action, ".", 2), ".", -1),
    ),
    (
        _source.in_(HTTP_SOURCES),
        func.substring_index(func.substring_index(AuditLog.action, ".", 3), ".", -1),
    ),
    else_="200",
)
_outcome = case(
    (
        AuditLog.action.in_(DOMAIN_FAILURE_ACTIONS),
        "failure",
    ),
    (_status.in_(("401", "403")), "denied"),
    (_status == "499", "aborted"),
    (_status >= "400", "failure"),
    else_="success",
)


async def audit_page(
    session: AsyncSession,
    page: Page,
    filters: AuditFilters,
    *,
    workspace_id: str | None,
    security_detail: bool,
) -> dict[str, Any]:
    """列表、总数和每日桶使用同事务与条件，任何安全细节过滤均先于聚合。"""
    predicates = []
    if workspace_id is not None:
        predicates.append(AuditLog.workspace_id == workspace_id)
    if not security_detail:
        predicates.append(_outcome == "success")
    if filters.actor_id is not None:
        predicates.append(AuditLog.actor_id == filters.actor_id)
    if filters.source is not None:
        predicates.append(_source == filters.source)
    if filters.outcome is not None:
        predicates.append(_outcome == filters.outcome)
    if filters.start is not None:
        predicates.append(AuditLog.created_at >= datetime.combine(filters.start, time.min))
    if filters.end is not None:
        predicates.append(AuditLog.created_at < datetime.combine(filters.end, time.min))
    if page.q:
        predicates.append(
            or_(
                *(
                    func.lower(field).contains(page.q.lower(), autoescape=True)
                    for field in (AuditLog.action, AuditLog.actor_id, AuditLog.target_id)
                )
            )
        )
    query = select(AuditLog, _source, _outcome).where(*predicates)
    # 审计查询本身也会追加事件，按发生时间升序避免每次翻页把刚写入的查询事件插到前页。
    rows, total = await page.rows(session, query.order_by(AuditLog.created_at, AuditLog.id))
    daily_from, daily_to = filters.daily_range(now())
    day_column = func.date(AuditLog.created_at)
    counts = (
        dict(
            (
                await session.execute(
                    select(day_column, func.count())
                    .where(
                        *predicates,
                        AuditLog.created_at >= datetime.combine(daily_from, time.min),
                        AuditLog.created_at < datetime.combine(daily_to, time.min),
                    )
                    .group_by(day_column)
                )
            )
            .tuples()
            .all()
        )
        if daily_from < daily_to
        else {}
    )
    days = [daily_from + timedelta(days=offset) for offset in range((daily_to - daily_from).days)]
    return {
        **page.result(
            [
                {
                    "id": row.id,
                    "actorId": row.actor_id,
                    "targetId": row.target_id,
                    "workspaceId": row.workspace_id,
                    "action": row.action,
                    "createdAt": stamp(row.created_at),
                    "source": source,
                    "outcome": outcome,
                }
                for row, source, outcome in rows
            ],
            total,
        ),
        "daily": [{"date": day.isoformat(), "count": counts.get(day, 0)} for day in days],
    }
