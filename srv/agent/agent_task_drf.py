"""Private Agent tasks track current workspace runs within authorized sessions.

They support database paging, idempotent creation, and stop tracking.
"""

from collections.abc import Callable
from typing import Any

from django.db.models import QuerySet, Case, IntegerField, Q, Value, When
from django.db.models.functions import Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.agent_session_drf import SessionAccess, owned_agent_session
from srv.agent.models import AgentSessionRow, AgentTaskRow
from srv.agent.services.agent_task_commands import FollowRequest, create_follow_task
from srv.agent.services.agent_tasks import (
    ACTIVE_TASK_STATES,
    task_representation,
)
from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.ai.services.ai_endpoints import endpoint_allowed
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.models import RunRow
from srv.execution.native_run_access import authorized_run
from srv.persistence.optional_values import ABSENT_TIME
from srv.reports.services.run_report_orm import RunReport
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, enums, identifier_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _CreateTask(RequestSerializer[dict[str, Any]]):
    requestId = serializers.CharField(trim_whitespace=False)
    runId = serializers.CharField(trim_whitespace=False)
    analyze = serializers.BooleanField(default=False)


def _task_data(task: AgentTaskRow, run: RunRow) -> dict[str, Any]:
    return task_representation(task.business_id, run.business_id, task, run.outcome)


def _analysis(
    request: Request,
    config: Settings,
    session: AgentSessionRow,
    tasks: list[AgentTaskRow],
    runs: dict[str, RunRow],
) -> dict[str, Any]:
    candidates = [row for row in tasks if row.analysis is not None and row.has_analysis_attempt_id]
    if not candidates:
        return {}
    try:
        workspace = authorize_workspace(request, session.workspace_id, Permission.EDIT)
    except Problem:
        return {}
    alias = native_state(request).alias
    usage = {
        row.business_id: row
        for row in AiGenerationRow.objects.using(alias)
        .filter(
            business_id__in={task.analysis_attempt_id for task in candidates},
            actor_id=session.user_id,
            workspace_id=session.workspace_id,
            status="SUCCEEDED",
        )
        .only("business_id", "provider_id", "data")
        if not row.data.get("metadataExpiredAt")
    }
    providers = {
        row.business_id: row
        for row in AiProviderRow.objects.using(alias)
        .filter(
            business_id__in={item.provider_id for item in usage.values()},
            workspace_id=session.workspace_id,
            enabled=True,
            deleted=False,
        )
        .only("business_id", "revision", "config")
        if endpoint_allowed(config, row.config.get("baseURL"))
    }
    analysis: dict[str, Any] = {}
    for task in candidates:
        source = usage.get(task.analysis_attempt_id)
        provider = providers.get(source.provider_id) if source is not None else None
        if (
            source is not None
            and provider is not None
            and provider.revision == source.data.get("providerRevision")
            and not RunReport(
                native_state(request).alias, workspace, runs[task.run_id]
            ).metadata_expired()
        ):
            analysis[task.business_id] = task.analysis
    return analysis


def _task_items(
    current: list[AgentTaskRow], scoped: dict[str, RunRow], visible: dict[str, Any]
) -> list[dict[str, Any]]:
    items = []
    for task in current:
        dto = _task_data(task, scoped[task.run_id])
        if task.business_id in visible:
            dto["analysis"] = visible[task.business_id]
        items.append(dto)
    return items


def _task_page_query(
    request: Request, workspace_id: str, session: AgentSessionRow
) -> tuple[QuerySet[AgentTaskRow], QuerySet[RunRow], Page]:
    args = DjangoQueryArguments(request.query_params)
    statuses = enums(args, "status", {*ACTIVE_TASK_STATES, "COMPLETED", "STOPPED", "FAILED"})
    page = Page.read(args)
    run_id = identifier_filter(args, "runId")
    alias = native_state(request).alias
    runs = RunRow.objects.using(alias).filter(workspace_id=workspace_id)
    query = AgentTaskRow.objects.using(alias).filter(
        session_id=session.business_id,
        run_id__in=runs.values("business_id"),
    )
    if run_id is not None:
        query = query.filter(run_id=run_id.lower())
    if statuses:
        query = query.filter(state__in=statuses)
    if page.q:
        term = page.q.lower()
        query = query.alias(
            folded_id=Lower("business_id"),
            folded_run=Lower("run_id"),
            folded_state=Lower("state"),
            folded_mode=Lower("mode"),
        ).filter(
            Q(folded_id__contains=term)
            | Q(folded_run__contains=term)
            | Q(folded_state__contains=term)
            | Q(folded_mode__contains=term)
        )
    return query, runs, page


class _TaskCollection(NativeAPIView):
    config: Settings | None = None

    def get(self, request: Request, workspace_id: str, session_id: str) -> Response:
        """Filter and page tasks within the private session and related-run scope.

        Analysis suggestions are projected for the current page by provider and report permissions.
        """
        session = owned_agent_session(request, workspace_id, session_id)
        query, runs, page = _task_page_query(request, workspace_id, session)
        total = query.count()
        offset = (page.page - 1) * page.size
        if offset >= total:
            return Response(page.result([], total))
        current = list(
            query.alias(
                active=Case(
                    When(state__in=ACTIVE_TASK_STATES, then=Value(1)),
                    default=Value(0),
                    output_field=IntegerField(),
                )
            ).order_by("-active", "-created_at", "business_id")[offset : offset + page.size]
        )
        scoped = {
            row.business_id: row
            for row in runs.filter(business_id__in={task.run_id for task in current})
        }
        assert self.config is not None
        visible = _analysis(request, self.config, session, current, scoped)
        items = _task_items(current, scoped, visible)
        return Response(page.result(items, total))

    def post(self, request: Request, workspace_id: str, session_id: str) -> Response:
        """Check the active session and run permission, and replay an existing task by request ID.

        After quota is satisfied, a new tracking or analysis request is registered.
        """
        session = owned_agent_session(
            request, workspace_id, session_id, SessionAccess(write=True, active=True)
        )
        data = self.body(request, "AgentTaskCreate", _CreateTask)
        _, run = authorized_run(request, workspace_id, data["runId"].lower())
        analyze = data["analyze"]
        if analyze:
            authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        request_id = "request:" + data["requestId"].lower()
        state = native_state(request)
        task = create_follow_task(
            state.alias, state.actor, session, run, FollowRequest(request_id, "MANUAL", analyze)
        )
        return Response(_task_data(task, run))


class _StopTask(NativeAPIView):
    def post(self, request: Request, workspace_id: str, session_id: str, task_id: str) -> Response:
        """Lock the given private task and close its pending checks and related analysis attempt.

        The original run state and any existing terminal result are preserved.
        """
        session = owned_agent_session(
            request, workspace_id, session_id, SessionAccess(write=True, active=True)
        )
        self.require_no_body(request)
        state = native_state(request)
        task = (
            AgentTaskRow.objects.using(state.alias)
            .select_for_update()
            .filter(business_id=task_id.lower(), session_id=session.business_id)
            .first()
        )
        if task is None:
            raise Problem(404, "AGENT_TASK_NOT_FOUND", "Background task not found")
        run = (
            RunRow.objects.using(state.alias)
            .filter(business_id=task.run_id, workspace_id=workspace_id)
            .first()
        )
        if run is None:
            raise Problem(404, "AGENT_TASK_NOT_FOUND", "Background task not found")
        if task.state in ACTIVE_TASK_STATES:
            task.state = "STOPPED"
            task.next_check_at = ABSENT_TIME
            task.has_next_check_at = False
            task.updated_by = state.actor
            task.save(update_fields=["state", "next_check_at", "has_next_check_at", "updated_by"])
            if task.has_analysis_attempt_id:
                AiGenerationRow.objects.using(state.alias).filter(
                    workspace_id=workspace_id,
                    actor_id=session.user_id,
                    business_id=task.analysis_attempt_id,
                    status="RUNNING",
                ).update(status="FAILED", updated_by=state.actor)
            workspace = authorize_workspace(request, workspace_id, Permission.VIEW, write=True)
            record_workspace_audit(request, workspace, "agent.task_stopped", task.business_id)
        return Response(_task_data(task, run))


def agent_task_views(config: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Bind the published methods for the task directory, creation, and stop operations.

    The directory receives the current configuration to recheck access scope for analysis content.
    """
    collection = _TaskCollection.as_view(config=config)
    return {
        ("agent-tasks", "GET"): collection,
        ("agent-tasks", "POST"): collection,
        ("agent-task-stop", "POST"): _StopTask.as_view(),
    }
