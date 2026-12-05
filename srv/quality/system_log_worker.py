"""Observe configured system logs while an online Run is active."""

import asyncio
from datetime import timedelta
from typing import TYPE_CHECKING

from django.db import DatabaseError
from django.db.models import Q

from srv.core.log import log
from srv.core.problem import Problem
from srv.execution.models import RunRow
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.quality.evidence_connections import LOG_KINDS
from srv.quality.models import EvidenceConnectionRow, RunSystemLogRow
from srv.quality.system_logs import fetch_collections, plan_collections, save_collections
from srv.workspaces.models import WorkspaceEvidenceSourceRow, WorkspaceRow

if TYPE_CHECKING:
    from srv.config.settings import Settings

_POLL_SECONDS = 20
_BATCH = 8
_PRUNE_BATCH = 250


def _active_runs(alias: str, settings: "Settings", after: int) -> list[tuple[int, str, str]]:
    spaces = WorkspaceRow.objects.using(alias).filter(archived=False).values("business_id")
    configured = WorkspaceEvidenceSourceRow.objects.using(alias).filter(
        deleted=False,
        workspace_id__in=spaces,
        log_source_key__in=settings.quality_log_sources,
    )
    connections = EvidenceConnectionRow.objects.using(alias).filter(
        deleted=False, workspace_id__in=spaces, enabled=True, kind__in=LOG_KINDS
    )
    return list(
        RunRow.objects.using(alias)
        .filter(
            Q(workspace_id__in=configured.values("workspace_id"))
            | Q(workspace_id__in=connections.values("workspace_id")),
            id__gt=after,
            state="RUNNING",
        )
        .exclude(source="OFFLINE_IMPORT")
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


async def observe_run(alias: str, settings: "Settings", workspace_id: str, run_id: str) -> None:
    """Fetch without holding MySQL locks, then recheck the current source before appending."""
    selection = await run_orm_transaction(
        alias, lambda: plan_collections(alias, settings, workspace_id, run_id)
    )
    records = await fetch_collections(settings, selection)

    def commit() -> dict[str, int]:
        _active_workspace(alias, workspace_id)
        return save_collections(alias, selection, records, employee_id=None)

    result = await run_orm_transaction(alias, commit, lock_installation=True, read_committed=True)
    if failures := result.get("failedSources"):
        log(
            "_undef",
            "system_logs.collection_partial",
            workspace_id=workspace_id,
            run_id=run_id,
            count=failures,
        )


def _prune(alias: str, settings: "Settings") -> bool:
    threshold = database_utc(alias) - timedelta(days=settings.metadata_retention_days)
    logs = RunSystemLogRow.objects.using(alias).filter(created_at__lt=threshold)
    identifiers = list(
        logs.order_by("created_at", "id").values_list("id", flat=True)[:_PRUNE_BATCH]
    )
    logs.filter(id__in=identifiers).delete()
    return len(identifiers) == _PRUNE_BATCH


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
