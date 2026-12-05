"""Use VeriQ private Test Agent sessions through the employee MCP entry point."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from srv.core.contracts import _schema
from srv.core.problem import Problem
from srv.mcp_api.operations import ExternalOperation, JsonObject
from srv.mcp_api.queries import IDENTIFIER, WORKSPACE, object_schema

if TYPE_CHECKING:
    from srv.accounts.auth.oauth import OAuthIdentity
    from srv.config.settings import Settings
    from srv.accounts.models import EmployeeRow
    from srv.persistence.db import Database

_DEFS = _schema()["$defs"]
_DOMAINS = ["GENERAL", "TEST_DESIGN", "EXECUTION_REPORT", "DEFECT_REPAIR"]
type Refresh = Callable[[], Awaitable[OAuthIdentity]] | None


def agent_operations(settings: "Settings") -> list[ExternalOperation]:
    """Register private session creation and routed turns under the existing employee identity."""
    from srv.accounts.auth.authorization import Permission, WorkspaceScope
    from srv.accounts.oauth_orm import resolve_native_oauth
    from srv.agent.services.agent_sessions import new_private_session, session_data
    from srv.agent.services.conversational_agent import ConversationalAgent, confirmation_actions
    from srv.operations.audit_context import audit_actor
    from srv.persistence.django_orm import orm_alias, run_orm_transaction
    from srv.workspaces.services.access_orm import authorize_workspace_member

    inflight: set[asyncio.Task[JsonObject]] = set()

    def settled(task: asyncio.Task[JsonObject]) -> None:
        inflight.discard(task)
        if not task.cancelled():
            task.exception()

    async def create(
        db: Database, grant: OAuthIdentity, session_id: str, args: JsonObject, _refresh: Refresh
    ) -> tuple[JsonObject, str]:
        alias = orm_alias(db.settings)

        def begin() -> JsonObject:
            employee, _ = resolve_native_oauth(alias, grant, session_id)
            workspace = authorize_workspace_member(
                alias, employee.business_id, args["workspaceId"], write=True
            )
            return session_data(
                new_private_session(
                    alias,
                    workspace.business_id,
                    employee.business_id,
                    args.get("title"),
                    audit_actor(),
                )
            )

        return await run_orm_transaction(
            alias, begin, lock_installation=True, read_committed=True
        ), session_id

    async def send(
        db: Database, grant: OAuthIdentity, session_id: str, args: JsonObject, refresh: Refresh
    ) -> tuple[JsonObject, str]:
        body = args["turn"]
        if confirmation_actions(body["text"]):
            raise Problem(
                409,
                "AGENT_WEB_CONFIRMATION_REQUIRED",
                "Review the proposal in the private Web conversation",
            )
        alias = orm_alias(db.settings)
        scope = WorkspaceScope(args["workspaceId"])

        async def refresh_employee() -> None:
            nonlocal grant
            if refresh:
                grant = await refresh()

        def current_employee(connection: str) -> EmployeeRow:
            employee, _ = resolve_native_oauth(connection, grant, session_id)
            return employee

        def authorize() -> None:
            employee = current_employee(alias)
            authorize_workspace_member(
                alias, employee.business_id, scope.workspace_id, Permission.EDIT, write=True
            )

        async def ignore(_event: str, _data: JsonObject) -> None:
            return

        await run_orm_transaction(alias, authorize)
        service = ConversationalAgent(
            db, settings, refresh_employee, native_identity=current_employee, mcp_origin=True
        )
        task = asyncio.create_task(service.submit_stream(scope, args["sessionId"], body, ignore))
        inflight.add(task)
        task.add_done_callback(settled)
        turn = await asyncio.shield(task)
        return {
            "sessionId": args["sessionId"],
            "turnId": turn["id"],
            "status": turn["status"],
            "domains": (turn.get("routing") or {}).get("domains", ["GENERAL"]),
            "requiresConfirmation": bool(turn.get("proposal") and not turn.get("receipt")),
            **{key: turn[key] for key in ("reply", "errorCode", "relatedRunId") if key in turn},
        }, session_id

    session_fields = {
        "id": IDENTIFIER,
        "workspaceId": IDENTIFIER,
        "title": {"type": "string", "maxLength": 160},
        "archived": {"type": "boolean"},
        "createdAt": _DEFS["Timestamp"],
    }
    turn_fields = {
        "sessionId": IDENTIFIER,
        "turnId": IDENTIFIER,
        "status": {"enum": ["RUNNING", "COMPLETED", "FAILED"]},
        "domains": {"type": "array", "items": {"enum": _DOMAINS}, "minItems": 1, "maxItems": 2},
        "requiresConfirmation": {"type": "boolean"},
        "reply": {"type": "string", "maxLength": 12000},
        "errorCode": {"type": "string", "maxLength": 80},
        "relatedRunId": IDENTIFIER,
    }
    fields = {
        "requestId": IDENTIFIER,
        "text": {**_DEFS["AgentTurnSubmit"]["properties"]["text"], "minLength": 1},
        "domain": _DEFS["AgentDomain"],
        "requirementDocumentId": IDENTIFIER,
        "runId": IDENTIFIER,
        "defectId": IDENTIFIER,
    }
    return [
        ExternalOperation(
            operation_id="createAgentSession",
            mcp_eligible=True,
            perform=create,
            input_schema=object_schema(
                {**WORKSPACE, "title": _DEFS["AgentSessionCreate"]["properties"]["title"]},
                ("workspaceId",),
            ),
            output_schema=object_schema(session_fields, tuple(session_fields)),
            allowed_output_fields=frozenset(session_fields),
        ),
        ExternalOperation(
            operation_id="submitAgentTurn",
            mcp_eligible=True,
            perform=send,
            input_schema=object_schema(
                {
                    **WORKSPACE,
                    "sessionId": IDENTIFIER,
                    "turn": object_schema(fields, ("requestId", "text")),
                },
                ("workspaceId", "sessionId", "turn"),
            ),
            output_schema=object_schema(
                turn_fields, ("sessionId", "turnId", "status", "domains", "requiresConfirmation")
            ),
            allowed_output_fields=frozenset(turn_fields),
        ),
    ]
