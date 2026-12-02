"""私有 Agent 会话的原生 DRF 创建、搜索分页、读取、改名和归档。"""

from collections.abc import Callable
from typing import Any
from uuid import uuid4

from django.db.models import QuerySet
from django.db.models.functions import Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .ai_provider_drf import enabled_model_provider
from .auth.authorization import Permission
from .control_orm import AgentSessionRow, AgentSettingsRow, AgentTurnRow
from .native_control import DjangoQueryArguments, NativeAPIView, native_employee, native_state
from .pagination import Page, boolean_filter
from .service import Problem, now, stamp
from .services.agent_capabilities import workspace_form_payload, workspace_form_rule
from .services.agent_sessions import DEFAULT_SESSION_TITLE
from .settings import Settings
from .workspace_drf import authorize_workspace, record_workspace_audit


class AgentSessionCreate(serializers.Serializer[Any]):
    title = serializers.CharField(trim_whitespace=False, required=False)


class AgentSessionRename(serializers.Serializer[Any]):
    title = serializers.CharField(trim_whitespace=False)


class _Settings(serializers.Serializer[dict[str, Any]]):
    defaultProviderId = serializers.CharField(allow_null=True, trim_whitespace=False)
    agentProviderId = serializers.CharField(allow_null=True, trim_whitespace=False)


class AgentProviderSettings(NativeAPIView):
    """读取当前配置的解析状态，并在同一事务验证、保存全部选择。"""

    configuration: Settings | None = None

    def get(self, request: Request, workspace_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        row = AgentSettingsRow.objects.using(alias).filter(workspace_id=workspace_id).first()
        default = (
            row.default_provider_id if row is not None and row.has_default_provider_id else None
        )
        dedicated = row.agent_provider_id if row is not None and row.has_agent_provider_id else None
        result = self._selection(default, dedicated)
        selected = dedicated or default
        if selected is not None:
            assert self.configuration is not None
            try:
                provider = enabled_model_provider(alias, workspace_id, selected, self.configuration)
            except Problem as problem:
                return Response(
                    {**result, "providerStatus": "UNAVAILABLE", "errorCode": problem.code}
                )
            return Response(self._selection(default, dedicated, provider.config))
        return Response(result)

    def put(self, request: Request, workspace_id: str) -> Response:
        assert self.configuration is not None
        data = self.body(request, "AgentSettingsWrite", _Settings)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        default = (
            data["defaultProviderId"].lower() if data["defaultProviderId"] is not None else None
        )
        dedicated = data["agentProviderId"].lower() if data["agentProviderId"] is not None else None
        state = native_state(request)
        configs = {
            identifier: enabled_model_provider(
                state.alias, workspace_id, identifier, self.configuration
            ).config
            for identifier in dict.fromkeys((default, dedicated))
            if identifier is not None
        }
        changes = {
            "default_provider_id": default or "",
            "has_default_provider_id": default is not None,
            "agent_provider_id": dedicated or "",
            "has_agent_provider_id": dedicated is not None,
            "updated_by": state.actor,
        }
        AgentSettingsRow.objects.using(state.alias).update_or_create(
            workspace_id=workspace_id,
            defaults=changes,
            create_defaults={**changes, "created_by": state.actor},
        )
        record_workspace_audit(request, workspace, "agent.settings.updated")
        return Response(self._selection(default, dedicated, configs.get(dedicated or default)))

    @staticmethod
    def _selection(
        default: str | None, dedicated: str | None, config: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        result = {
            "defaultProviderId": default,
            "agentProviderId": dedicated,
            "resolvedProviderId": None,
            "providerStatus": "UNCONFIGURED",
        }
        if config is not None:
            result.update(resolvedProviderId=dedicated or default, providerStatus="READY")
            if "supportsImages" in config:
                result["supportsImages"] = config["supportsImages"]
        return result


def _sessions(
    request: Request,
    workspace_id: str,
    *,
    write: bool = False,
    permission: Permission = Permission.VIEW,
) -> QuerySet[AgentSessionRow]:
    authorize_workspace(request, workspace_id, permission, write=write)
    return AgentSessionRow.objects.using(native_state(request).alias).filter(
        workspace_id=workspace_id, user_id=native_employee(request).business_id
    )


def owned_agent_session(
    request: Request,
    workspace_id: str,
    session_id: str,
    *,
    write: bool = False,
    permission: Permission = Permission.VIEW,
    active: bool = False,
) -> AgentSessionRow:
    row = (
        _sessions(request, workspace_id, write=write, permission=permission)
        .filter(business_id=session_id.lower())
        .first()
    )
    if row is None:
        raise Problem(404, "AGENT_SESSION_NOT_FOUND", "Conversation session not found")
    if active and row.archived:
        raise Problem(409, "AGENT_SESSION_ARCHIVED", "Conversation session is archived")
    return row


def _payload(row: AgentSessionRow) -> dict[str, str | bool]:
    return {
        "id": row.business_id,
        "workspaceId": row.workspace_id,
        "title": row.title,
        "createdAt": stamp(row.created_at),
        "archived": row.archived,
    }


class AgentWorkspaceForm(NativeAPIView):
    """只在原员工会话仍有效且员工有当前领域权限时重新交付表单入口。"""

    def get(self, request: Request, workspace_id: str, session_id: str, turn_id: str) -> Response:
        session = owned_agent_session(request, workspace_id, session_id, active=True)
        turn = (
            AgentTurnRow.objects.using(native_state(request).alias)
            .filter(
                business_id=turn_id.lower(),
                session__business_id=session.business_id,
            )
            .only("status", "workspace_capability")
            .first()
        )
        if turn is None:
            raise Problem(404, "AGENT_TURN_NOT_FOUND", "Conversation turn not found")
        if turn.status != "COMPLETED" or not turn.workspace_capability:
            raise Problem(404, "AGENT_FORM_NOT_FOUND", "Workspace form not found")
        permission, write = workspace_form_rule(turn.workspace_capability, opening=True)
        authorize_workspace(request, workspace_id, permission, write=write)
        return Response(workspace_form_payload(workspace_id, turn.workspace_capability))


class AgentSessions(NativeAPIView):
    def get(self, request: Request, workspace_id: str) -> Response:
        queryset = _sessions(request, workspace_id)
        args = DjangoQueryArguments(request.query_params)
        archived = bool(boolean_filter(args, "archived"))
        page = Page.read(args)
        queryset = queryset.filter(archived=archived)
        if page.q:
            queryset = queryset.alias(folded_title=Lower("title")).filter(
                folded_title__contains=page.q.lower()
            )
        count = queryset.count()
        offset = (page.page - 1) * page.size
        rows = (
            queryset.order_by("-created_at", "-business_id")[offset : offset + page.size]
            if offset < count
            else []
        )
        return Response(page.result([_payload(row) for row in rows], count))

    def post(self, request: Request, workspace_id: str) -> Response:
        data = self.body(request, "AgentSessionCreate", AgentSessionCreate)
        queryset = _sessions(request, workspace_id, write=True)
        actor = native_state(request).actor
        title = data.get("title")
        row = queryset.create(
            business_id=str(uuid4()),
            workspace_id=workspace_id,
            user_id=native_employee(request).business_id,
            title=title.strip() if title is not None else DEFAULT_SESSION_TITLE,
            title_locked=title is not None,
            created_at=now(),
            archived=False,
            created_by=actor,
            updated_by=actor,
        )
        return Response(_payload(row), status=201)


class AgentSessionDetails(NativeAPIView):
    def get(self, request: Request, workspace_id: str, session_id: str) -> Response:
        return Response(_payload(owned_agent_session(request, workspace_id, session_id)))

    def patch(self, request: Request, workspace_id: str, session_id: str) -> Response:
        data = self.body(request, "AgentSessionRename", AgentSessionRename)
        row = owned_agent_session(request, workspace_id, session_id, write=True)
        if row.title != data["title"].strip() or not row.title_locked:
            row.title = data["title"].strip()
            row.title_locked = True
            row.updated_by = native_state(request).actor
            row.save(update_fields=["title", "title_locked", "updated_by"])
        return Response(_payload(row))

    def delete(self, request: Request, workspace_id: str, session_id: str) -> Response:
        row = owned_agent_session(request, workspace_id, session_id, write=True)
        if not row.archived:
            row.archived = True
            row.updated_by = native_state(request).actor
            row.save(update_fields=["archived", "updated_by"])
        return Response({})


def agent_session_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    collection, detail = AgentSessions.as_view(), AgentSessionDetails.as_view()
    configuration = AgentProviderSettings.as_view(configuration=settings)
    return {
        ("agent-settings", "GET"): configuration,
        ("agent-settings", "PUT"): configuration,
        ("agent-workspace-form", "GET"): AgentWorkspaceForm.as_view(),
        ("agent-sessions", "GET"): collection,
        ("agent-sessions", "POST"): collection,
        ("agent-session", "GET"): detail,
        ("agent-session", "PATCH"): detail,
        ("agent-session", "DELETE"): detail,
    }
