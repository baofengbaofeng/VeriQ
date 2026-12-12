"""Observe configured system logs while an online Run is active."""

import asyncio
from collections.abc import Awaitable, Callable
from datetime import timedelta
from time import monotonic
from typing import TYPE_CHECKING
from uuid import uuid4

from django.db import DatabaseError
from django.db.models import Exists, OuterRef, Q, QuerySet

from srv.core.log import log
from srv.core.problem import Problem
from srv.execution.models import RunRow
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.persistence.optional_values import ABSENT_TIME
from srv.quality.evidence_connections import LOG_KINDS
from srv.quality.models import (
    DatabaseEvidenceRow,
    EvidenceConnectionRow,
    RunLogPollRow,
    RunSystemLogRow,
)
from srv.quality.system_logs import (
    LogCollections,
    fetch_collections,
    plan_collections,
    save_collections,
)
from srv.workspaces.models import WorkspaceEvidenceSourceRow, WorkspaceRow

if TYPE_CHECKING:
    from srv.config.settings import Settings

_POLL_SECONDS = 20
# Three renewal intervals leave room for scheduling delays and several bounded source reads.
_RENEW_SECONDS = 10
_LEASE = timedelta(seconds=30)
_ACTOR = "SYSTEM:quality-system-logs"
_BATCH = 8
_PRUNE_BATCH = 250


def _eligible_runs(alias: str, settings: "Settings") -> QuerySet[RunRow]:
    spaces = WorkspaceRow.objects.using(alias).filter(archived=False).values("business_id")
    configured = WorkspaceEvidenceSourceRow.objects.using(alias).filter(
        deleted=False,
        workspace_id__in=spaces,
        log_source_key__in=settings.quality_log_sources,
    )
    connections = EvidenceConnectionRow.objects.using(alias).filter(
        deleted=False, workspace_id__in=spaces, enabled=True, kind__in=LOG_KINDS
    )
    return (
        RunRow.objects.using(alias)
        .filter(
            Q(workspace_id__in=configured.values("workspace_id"))
            | Q(workspace_id__in=connections.values("workspace_id")),
            state="RUNNING",
        )
        .exclude(source="OFFLINE_IMPORT")
    )


def _active_runs(alias: str, settings: "Settings", after: int) -> list[tuple[int, str, str]]:
    # Filter out cooldowns and live leases in the read snapshot before contending for the installation lock.
    now = database_utc(alias)
    waiting = RunLogPollRow.objects.using(alias).filter(
        Q(next_due_at__gt=now) | Q(lease_until__gt=now),
        workspace_id=OuterRef("workspace_id"),
        run_id=OuterRef("business_id"),
    )
    return list(
        _eligible_runs(alias, settings)
        .filter(~Exists(waiting), id__gt=after)
        .order_by("id")
        .values_list("id", "workspace_id", "business_id")[:_BATCH]
    )


def _active_workspace(alias: str, workspace_id: str) -> None:
    if (
        not WorkspaceRow.objects.using(alias)
        .filter(business_id=workspace_id, archived=False)
        .exists()
    ):
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")


def _claim(
    alias: str, settings: "Settings", workspace_id: str, run_id: str
) -> tuple[str, LogCollections] | None:
    """Claim and freeze sources under the installation lock before starting external reads."""
    if (
        not _eligible_runs(alias, settings)
        .filter(workspace_id=workspace_id, business_id=run_id)
        .exists()
    ):
        return None
    rows = RunLogPollRow.objects.using(alias).filter(workspace_id=workspace_id, run_id=run_id)
    row = rows.first()
    now = database_utc(alias)
    if row and (row.next_due_at > now or row.lease_until > now):
        return None

    try:
        selection = plan_collections(alias, settings, workspace_id, run_id)
    except Problem as error:
        selection = None
        log(
            "_undef",
            "system_logs.collection_skipped",
            workspace_id=workspace_id,
            run_id=run_id,
            code=error.code,
        )
    token = str(uuid4()) if selection else None
    now = database_utc(alias)
    defaults = {
        "has_lease": selection is not None,
        "lease_token": token or "",
        "lease_until": now + _LEASE if selection else ABSENT_TIME,
        "next_due_at": now if selection else now + timedelta(seconds=_POLL_SECONDS),
        "updated_by": _ACTOR,
    }
    if row:
        rows.update(**defaults)
    else:
        RunLogPollRow.objects.using(alias).create(
            workspace_id=workspace_id, run_id=run_id, created_by=_ACTOR, **defaults
        )
    if token is None or selection is None:
        return None
    log(
        "_undef",
        "system_logs.takeover" if row and row.lease_token else "system_logs.claimed",
        workspace_id=workspace_id,
        run_id=run_id,
    )
    return token, selection


async def observe_run(alias: str, settings: "Settings", workspace_id: str, run_id: str) -> None:
    """Renew during I/O; a successor can discard every late write from an expired holder."""

    def transaction[Result](operation: Callable[[], Result]) -> Awaitable[Result]:
        return run_orm_transaction(alias, operation, lock_installation=True, read_committed=True)

    claim = await transaction(lambda: _claim(alias, settings, workspace_id, run_id))
    if claim is None:
        return
    token, selection = claim
    rows = RunLogPollRow.objects.using(alias).filter(
        workspace_id=workspace_id, run_id=run_id, lease_token=token
    )

    def renew() -> bool:
        now = database_utc(alias)
        return bool(
            rows.filter(lease_until__gt=now).update(lease_until=now + _LEASE, updated_by=_ACTOR)
        )

    started = monotonic()
    fetch = asyncio.create_task(fetch_collections(settings, selection))
    try:
        while not fetch.done():
            await asyncio.wait({fetch}, timeout=_RENEW_SECONDS)
            if not fetch.done():
                try:
                    renewed = await transaction(renew)
                except DatabaseError:
                    log(
                        "_undef",
                        "system_logs.renewal_unavailable",
                        workspace_id=workspace_id,
                        run_id=run_id,
                    )
                    raise
                if not renewed:
                    log(
                        "_undef",
                        "system_logs.renewal_lost",
                        workspace_id=workspace_id,
                        run_id=run_id,
                    )
                    return
        records = fetch.result()
    finally:
        fetch.cancel()
        await asyncio.gather(fetch, return_exceptions=True)

    def commit() -> None:
        now = database_utc(alias)
        if not rows.filter(lease_until__gt=now).exists():
            log("_undef", "system_logs.result_superseded", workspace_id=workspace_id, run_id=run_id)
            return
        failed_sources = 0
        try:
            _active_workspace(alias, workspace_id)
            # save_collections raises a source error only if every planned source failed.
            failed_sources = len(selection.selections) + len(selection.unreadable)
            result = save_collections(alias, selection, records, employee_id=None)
        except Problem as error:
            log(
                "_undef",
                "system_logs.collection_skipped",
                workspace_id=workspace_id,
                run_id=run_id,
                code=error.code,
                count=failed_sources,
                proc_time=monotonic() - started,
            )
        else:
            log(
                "_undef",
                (
                    "system_logs.collection_partial"
                    if result.get("failedSources")
                    else "system_logs.collected"
                ),
                workspace_id=workspace_id,
                run_id=run_id,
                count=result.get("failedSources", 0),
                proc_time=monotonic() - started,
            )
        rows.update(
            has_lease=False,
            lease_token="",
            lease_until=ABSENT_TIME,
            next_due_at=database_utc(alias) + timedelta(seconds=_POLL_SECONDS),
            updated_by=_ACTOR,
        )

    await transaction(commit)


def _prune(alias: str, settings: "Settings") -> bool:
    threshold = database_utc(alias) - timedelta(days=settings.metadata_retention_days)
    logs = RunSystemLogRow.objects.using(alias).filter(created_at__lt=threshold)
    identifiers = list(
        logs.order_by("created_at", "id").values_list("id", flat=True)[:_PRUNE_BATCH]
    )
    logs.filter(id__in=identifiers).delete()
    expired_runs = RunRow.objects.using(alias).filter(state="FINISHED", created_at__lt=threshold)
    expired = DatabaseEvidenceRow.objects.using(alias).filter(
        Q(created_at__lt=threshold) | Q(run_id__in=expired_runs.values("business_id"))
    )
    snapshots = list(expired.order_by("id").values_list("id", flat=True)[:_PRUNE_BATCH])
    expired.filter(id__in=snapshots).delete()
    now = database_utc(alias)
    active_ids = RunRow.objects.using(alias).filter(state="RUNNING").values("business_id")
    terminal = (
        RunLogPollRow.objects.using(alias)
        .exclude(run_id__in=active_ids)
        .filter(lease_until__lte=now)
    )
    finished = list(terminal.order_by("id").values_list("id", flat=True)[:_PRUNE_BATCH])
    terminal.filter(id__in=finished).delete()
    return max(len(identifiers), len(snapshots), len(finished)) == _PRUNE_BATCH


async def _prune_expired(alias: str, settings: "Settings") -> None:
    while True:
        try:
            backlog = await run_orm_transaction(
                alias, lambda: _prune(alias, settings), lock_installation=True, read_committed=True
            )
        except DatabaseError:
            log("_undef", "system_logs.retention_database_unavailable")
            backlog = False
        await asyncio.sleep(1 if backlog else 900)


async def _observe_active_runs(alias: str, settings: "Settings") -> None:
    after = 0
    while True:
        try:
            runs = await run_orm_transaction(alias, lambda: _active_runs(alias, settings, after))
            for record, workspace_id, run_id in runs:
                try:
                    await observe_run(alias, settings, workspace_id, run_id)
                except Problem as error:
                    log(
                        "_undef",
                        "system_logs.collection_skipped",
                        workspace_id=workspace_id,
                        run_id=run_id,
                        code=error.code,
                    )
                after = record
            if len(runs) < _BATCH:
                after = 0
        except DatabaseError:
            log("_undef", "system_logs.database_unavailable")
        await asyncio.sleep(_POLL_SECONDS)


async def serve_system_log_worker(settings: "Settings") -> None:
    """Observe active runs and drain expired evidence independently in bounded transactions."""
    alias = orm_alias(settings)
    async with asyncio.TaskGroup() as tasks:
        tasks.create_task(_prune_expired(alias, settings))
        if (
            settings.quality_log_sources
            or settings.quality_log_roots
            or settings.quality_evidence_https_origins
            or settings.quality_evidence_ssh_hosts
        ):
            tasks.create_task(_observe_active_runs(alias, settings))
