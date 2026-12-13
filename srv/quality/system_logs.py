"""Collect and read redacted system logs correlated to one authorized Run."""

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from hashlib import sha256
from typing import TypedDict, Unpack, TYPE_CHECKING, Any
from uuid import uuid4

from django.db.models import Q, QuerySet
from django.db.models.functions import Lower

from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.services.run_queries_orm import get_workspace_run
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.quality import configured_log_reader
from srv.quality.evidence_connections import (
    log_read_policy,
    LOG_KINDS,
    Connection,
    connection_rows,
    open_connection,
    require_current_connection,
)
from srv.quality.evidence_sources import evidence_source
from srv.quality.models import EvidenceConnectionRow, RunSystemLogRow
from srv.quality.system_log_sources import SystemLogSourceError, fetch_system_logs
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.config.settings import Settings
    from srv.quality.system_log_sources import SystemLogEvent
    from srv.workspaces.models import WorkspaceEvidenceSourceRow

_MAX_EVENTS_PER_RUN = 10_000
_CONNECTION_PREFIX = "connection:"


@dataclass(frozen=True)
class LogCollection:
    """Freeze the approved source and bounds before leaving the authorization transaction."""

    workspace_id: str
    run_id: str
    source_key: str
    revision: int
    start: datetime
    end: datetime
    connection: Connection | None = field(default=None, repr=False)


@dataclass(frozen=True)
class LogCollections:
    """Freeze a workspace run and its selected sources for external reads."""

    selections: tuple[LogCollection, ...]
    unreadable: tuple[Problem, ...] = ()


def _enabled_log_connections(alias: str, workspace_id: str) -> QuerySet[EvidenceConnectionRow]:
    """Select the live log connections eligible for collection in this workspace."""
    return connection_rows(alias, workspace_id).filter(enabled=True, kind__in=LOG_KINDS)


def system_log_source_configured(
    alias: str, settings: "Settings", workspace_id: str, legacy: "WorkspaceEvidenceSourceRow | None"
) -> bool:
    """Check configured sources without opening a connection or decrypting credentials."""
    return bool(legacy and legacy.log_source_key in settings.quality_log_sources) or (
        _enabled_log_connections(alias, workspace_id).exists()
    )


def plan_collections(
    alias: str, settings: "Settings", workspace_id: str, run_id: str
) -> LogCollections:
    """Freeze independently approved sources without blocking siblings on a failed credential."""
    run = get_workspace_run(alias, workspace_id, run_id)
    if run.source == "OFFLINE_IMPORT":
        raise Problem(
            409, "SYSTEM_LOG_RUN_UNSUPPORTED", "System log collection requires an online run"
        )
    end = database_utc(alias)
    start = max(run.created_at, end - timedelta(hours=24))
    legacy = evidence_source(alias, workspace_id)
    selections = []
    unreadable = []
    if legacy and legacy.log_source_key in settings.quality_log_sources:
        selections.append(
            LogCollection(
                workspace_id, run.business_id, legacy.log_source_key, legacy.revision, start, end
            )
        )
    for row in _enabled_log_connections(alias, workspace_id).order_by("id"):
        try:
            connection = open_connection(settings, row)
        except Problem as error:
            unreadable.append(error)
        else:
            selections.append(
                LogCollection(
                    workspace_id,
                    run.business_id,
                    _CONNECTION_PREFIX + connection.id,
                    connection.revision,
                    start,
                    end,
                    connection,
                )
            )
    if not selections:
        if unreadable:
            raise unreadable[0]
        raise Problem(409, "SYSTEM_LOG_SOURCE_UNKNOWN", "Configure an approved system log source")
    return LogCollections(tuple(selections), tuple(unreadable))


async def collect_events(settings: "Settings", selection: LogCollection) -> list["SystemLogEvent"]:
    """Read the approved source outside the caller's database transaction."""
    try:
        if connection := selection.connection:
            return await configured_log_reader.read_configured_logs(
                connection.kind,
                connection.configuration,
                connection.secret,
                run_id=selection.run_id,
                start=selection.start,
                end=selection.end,
                **log_read_policy(settings),
            )
        return await fetch_system_logs(
            settings, selection.source_key, selection.run_id, selection.start, selection.end
        )
    except SystemLogSourceError as error:
        raise Problem(
            502, error.code, "The configured system log source could not be read"
        ) from None


def save_collection(
    alias: str, planned: LogCollection, records: list["SystemLogEvent"], *, employee_id: str | None
) -> dict[str, int]:
    """Deduplicate and save a bounded append under the installation write lock."""
    if planned.connection is not None:
        row = require_current_connection(alias, planned.connection)
        current = row.enabled
    else:
        legacy = evidence_source(alias, planned.workspace_id)
        current = (
            legacy is not None
            and legacy.revision == planned.revision
            and legacy.log_source_key == planned.source_key
        )
    if not current:
        raise Problem(
            409, "EVIDENCE_SOURCE_CONFLICT", "Workspace evidence settings changed during collection"
        )
    get_workspace_run(alias, planned.workspace_id, planned.run_id)
    seen = {
        sha256(
            canonical_bytes([stamp(event.event_at), event.level, event.service, event.message])
        ).hexdigest(): event
        for event in records
        if planned.start <= event.event_at <= planned.end
    }
    scoped = RunSystemLogRow.objects.using(alias).filter(
        workspace_id=planned.workspace_id, run_id=planned.run_id
    )
    existing = set(
        scoped.filter(source_key=planned.source_key, event_hash__in=seen).values_list(
            "event_hash", flat=True
        )
    )
    remaining = max(0, _MAX_EVENTS_PER_RUN - scoped.count())
    timestamp = database_utc(alias)
    actor = f"USER:{employee_id}" if employee_id else "SYSTEM:quality-system-logs"
    inserts = [
        RunSystemLogRow(
            business_id=str(uuid4()),
            workspace_id=planned.workspace_id,
            run_id=planned.run_id,
            source_key=planned.source_key,
            event_hash=digest,
            event_at=event.event_at,
            level=event.level,
            service=event.service,
            message=event.message,
            created_at=timestamp,
            updated_at=timestamp,
            created_by=actor,
            updated_by=actor,
        )
        for digest, event in seen.items()
        if digest not in existing
    ][:remaining]
    if inserts:
        RunSystemLogRow.objects.using(alias).bulk_create(inserts)
        record_domain_audit(
            alias,
            actor,
            "run.system_logs.collected",
            planned.run_id,
            actor_id=employee_id,
            workspace_id=planned.workspace_id,
        )
    return {"matched": len(seen), "saved": len(inserts)}


async def fetch_collections(
    settings: "Settings", plan: LogCollections
) -> list[tuple[LogCollection, list["SystemLogEvent"] | Problem]]:
    """Limit concurrent connections per collection and preserve each source's failure result."""
    gate = asyncio.Semaphore(4)

    async def read(
        selection: LogCollection,
    ) -> tuple[LogCollection, list["SystemLogEvent"] | Problem]:
        async with gate:
            try:
                return selection, await collect_events(settings, selection)
            except Problem as problem:
                return selection, problem

    return await asyncio.gather(*(read(selection) for selection in plan.selections))


def save_collections(
    alias: str,
    plan: LogCollections,
    results: list[tuple[LogCollection, list["SystemLogEvent"] | Problem]],
    *,
    employee_id: str | None,
) -> dict[str, int]:
    """Skip a failed or superseded source without discarding independently verified sources."""
    failures = list(plan.unreadable)
    matched = saved = successes = 0
    for selection, events in results:
        if isinstance(events, Problem):
            failures.append(events)
            continue
        try:
            result = save_collection(alias, selection, events, employee_id=employee_id)
        except Problem as problem:
            failures.append(problem)
            continue
        successes += 1
        matched += result["matched"]
        saved += result["saved"]
    if not successes:
        raise failures[0]
    return {
        "matched": matched,
        "saved": saved,
        **({"failedSources": len(failures)} if failures else {}),
    }


def retained_logs(
    alias: str, settings: "Settings", workspace_id: str, run_id: str
) -> QuerySet[RunSystemLogRow]:
    """Scope to retained entries for one already authorized run."""
    threshold = database_utc(alias) - timedelta(days=settings.metadata_retention_days)
    return RunSystemLogRow.objects.using(alias).filter(
        workspace_id=workspace_id,
        run_id=run_id,
        deleted=False,
        created_at__gte=threshold,
    )


def _matching_logs(
    rows: QuerySet[RunSystemLogRow], search: str, levels: tuple[str, ...]
) -> QuerySet[RunSystemLogRow]:
    """Restrict the authorized lines without narrowing the available level choices."""
    if levels:
        rows = rows.filter(level__in=levels)
    if search:
        query = search.lower()
        rows = rows.alias(
            message_query=Lower("message"),
            service_query=Lower("service"),
            level_query=Lower("level"),
        )
        rows = rows.filter(
            Q(message_query__contains=query)
            | Q(service_query__contains=query)
            | Q(level_query__contains=query)
        )
    return rows


class LogFilters(TypedDict, total=False):
    """Keep optional parameters explicit for log_page callers."""

    levels: tuple[str, ...]
    include_levels: bool


def log_page(
    alias: str,
    settings: "Settings",
    workspace_id: str,
    run_id: str,
    page: Page,
    **options: Unpack[LogFilters],
) -> dict[str, Any]:
    """Read and page stored redacted lines with predictable newest-first ordering."""
    run = get_workspace_run(alias, workspace_id, run_id)
    rows = retained_logs(alias, settings, workspace_id, run.business_id)
    available_levels = (
        list(rows.order_by("level").values_list("level", flat=True).distinct())
        if options.get("include_levels", False)
        else []
    )
    rows = _matching_logs(rows, page.q, options.get("levels", ()))
    count = rows.count()
    offset = (page.page - 1) * page.size
    current = list(
        rows.order_by(*page.ordering())[offset : offset + page.size] if offset < count else ()
    )
    labels = _source_labels(alias, workspace_id, current)
    result = page.result(
        [
            {
                "id": row.business_id,
                "eventAt": stamp(row.event_at),
                "level": row.level,
                "service": row.service,
                "message": row.message,
                **(
                    {"sourceName": label}
                    if (label := labels.get(row.source_key.removeprefix(_CONNECTION_PREFIX)))
                    and row.source_key.startswith(_CONNECTION_PREFIX)
                    else {}
                ),
            }
            for row in current
        ],
        count,
    )
    if options.get("include_levels", False):
        result["availableLevels"] = available_levels
    return result


def _source_labels(alias: str, workspace_id: str, current: list[RunSystemLogRow]) -> dict[str, str]:
    """Fetch connection names only for sources represented on the current page."""
    ids = [
        row.source_key.removeprefix(_CONNECTION_PREFIX)
        for row in current
        if row.source_key.startswith(_CONNECTION_PREFIX)
    ]
    return dict(
        connection_rows(alias, workspace_id)
        .filter(business_id__in=ids)
        .values_list("business_id", "name")
    )
