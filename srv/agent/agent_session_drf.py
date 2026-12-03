"""Native Agent session endpoints scope private data by workspace and employee.

They provide paging, creation, rename, archive, and form entry points.
"""

from collections.abc import Callable
from typing import Any
from uuid import uuid4

from django.db.models import QuerySet
from django.db.models.functions import Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.models import AgentSessionRow, AgentSettingsRow, AgentTurnRow
from srv.agent.services.agent_capabilities import workspace_form_payload, workspace_form_rule
from srv.agent.services.agent_sessions import DEFAULT_SESSION_TITLE
from srv.ai.services.provider_orm import enabled_model_provider
from srv.config.settings import Settings
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, boolean_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class AgentSessionCreate(RequestSerializer[Any]):
    """The creation request may supply a title to lock manual naming.

    When omitted, the initial name is used and later turns may refine the session title.
    """

    title = serializers.CharField(trim_whitespace=False, required=False)


class AgentSessionRename(RequestSerializer[Any]):
    """The rename request must provide an explicit title.

    The write endpoint normalizes outer whitespace and locks the manual title for later session turns.
    """

    title = serializers.CharField(trim_whitespace=False)


class _Settings(RequestSerializer[dict[str, Any]]):
    defaultProviderId = serializers.CharField(allow_null=True, trim_whitespace=False)
    agentProviderId = serializers.CharField(allow_null=True, trim_whitespace=False)


class AgentProviderSettings(NativeAPIView):
    """Read the resolution state of the default and dedicated provider selections.

    Updates verify each selected provider's current availability in the same workspace transaction.
    """

    configuration: Settings | None = None

    def get(self, request: Request, workspace_id: str) -> Response:
        """Verify workspace view permission and resolve the dedicated provider first.

        The response returns the ready, unconfigured, or unavailable status and public capability
        flags.
        """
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
        """Check workspace management permission and write state.

        Availability is rechecked for the default and dedicated providers separately before saving
        the selection and domain audit.
        """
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
    """Within an authorized workspace, scope to the current employee and given session ID.

    Write and active-session entry points may enable extra checks.
    """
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
    """When an employee reopens a form, recheck the private session, settled turn, and domain capability.

    The form's purpose determines whether the workspace must be writable.
    """

    def get(self, request: Request, workspace_id: str, session_id: str, turn_id: str) -> Response:
        """Read a settled turn of the current employee's active session.

        The stored form capability and current domain permission are verified before returning the
        original workspace entry point.
        """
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
    """Provide the current employee with a private session directory and creation entry point.

    The list defaults to active sessions and supports search and paging.
    """

    def get(self, request: Request, workspace_id: str) -> Response:
        """Filter by current employee and workspace, archive state, and title.

        The total is computed over the same query scope, and the target page of newest sessions is
        returned.
        """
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
        """Create a private session in the current employee's writable workspace.

        The title comes from the contract or uses the default, and the manual title lock state is
        recorded.
        """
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
    """Session details, rename, and archive are bounded by the current employee and workspace.

    Writes reuse the workspace state and original session ID.
    """

    def get(self, request: Request, workspace_id: str, session_id: str) -> Response:
        """Read private session data under the current employee's view permission in the target workspace.

        The response returns the public title, archive state, and creation time.
        """
        return Response(_payload(owned_agent_session(request, workspace_id, session_id)))

    def patch(self, request: Request, workspace_id: str, session_id: str) -> Response:
        """After confirming session ownership and workspace writability, save the normalized title.

        The manual title lock is enabled to preserve the employee's naming decision.
        """
        data = self.body(request, "AgentSessionRename", AgentSessionRename)
        row = owned_agent_session(request, workspace_id, session_id, write=True)
        if row.title != data["title"].strip() or not row.title_locked:
            row.title = data["title"].strip()
            row.title_locked = True
            row.updated_by = native_state(request).actor
            row.save(update_fields=["title", "title_locked", "updated_by"])
        return Response(_payload(row))

    def delete(self, request: Request, workspace_id: str, session_id: str) -> Response:
        """Record archive state on a session owned by the current employee in a writable workspace.

        The original session keeps its record, and repeated operations return an empty object.
        """
        row = owned_agent_session(request, workspace_id, session_id, write=True)
        if not row.archived:
            row.archived = True
            row.updated_by = native_state(request).actor
            row.save(update_fields=["archived", "updated_by"])
        return Response({})


def agent_session_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble workspace model selection, session collection and details, and the form read method.

    Configuration is injected to resolve effective providers.
    """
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
