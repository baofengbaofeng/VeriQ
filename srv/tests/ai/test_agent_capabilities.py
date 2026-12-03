"""Verify that form entry points in conversations follow the current employee and workspace role.

Cards contain only restricted enumerations and workspace identifiers, never credentials or executable
parameters.
"""

from uuid import uuid4

import httpx
import pytest
from emulator import emulator
from test_agent_sessions import _create, _scope
from test_conversational_agent import conversation, submit
from employee_fixture import client, new_member, workspace

from srv.core.contracts import _schema
from srv.core.problem import Problem
from srv.agent.services.agent_capabilities import CAPABILITY_IDS
from srv.agent.services.agent_response_policy import agent_response_schema
from srv.agent.services.agent_tools import configuration_tools
from srv.core.validation import validate_api
from srv.persistence.django_orm import orm_alias, run_orm_transaction


def test_model_can_only_request_named_workspace_forms():
    """The model can select only one registered form name.

    Extra targets, request bodies, or access credentials cannot pass the public tool's input validation.
    """
    tool = configuration_tools(agent_response_schema()["$defs"])["open_workspace_form_v1"]
    assert tool.name == "open_workspace_form_v1" and tool.result_kind == "workspace_form"
    assert list(CAPABILITY_IDS) == _schema()["$defs"]["AgentWorkspaceCapability"]["enum"]
    for capability in CAPABILITY_IDS:
        tool.validate_arguments({"capability": capability})
    for args in [
        {},
        {"capability": "UNKNOWN"},
        {"capability": "AI_PROVIDERS", "url": "https://example.invalid"},
        {"capability": "HTTP_DATASET", "workspaceId": str(uuid4())},
        {"capability": "AUTH_CREDENTIALS", "apiKey": "fictional"},
    ]:
        with pytest.raises(Problem, match="Review") as error:
            tool.validate_arguments(args)
        assert error.value.code == "AGENT_TOOL_ARGUMENTS_INVALID"


async def test_workspace_cards_recheck_role_scope_and_archive_without_mutating(site):
    """Change roles and archive the workspace through real member management entry points.

    Cards already issued cannot serve as authorization for later administrative form opening.
    """
    c, db = site
    ws = await _scope(c)
    foreign = await workspace(c, "foreign")
    uid = await new_member(c, ws, role="ADMIN")
    alias = orm_alias(db.settings)
    from srv.accounts.models import EmployeeRow
    from srv.agent.services.agent_reply_orm import native_workspace_form
    from srv.workspaces.services.access_orm import authorize_workspace_member

    async def card(name, target=ws):
        """Read the actual account and membership in a separate transaction so rechecks see committed changes."""

        def open_current_form():
            actor = EmployeeRow.objects.using(alias).get(business_id=uid, disabled=False)
            current = authorize_workspace_member(alias, uid, target)
            return native_workspace_form(current, actor, name)

        return await run_orm_transaction(alias, open_current_form)

    assert await card("AUTH_CREDENTIALS") == {
        "type": "OPEN_WORKSPACE_FORM",
        "workspaceId": ws,
        "capability": "AUTH_CREDENTIALS",
    }
    with pytest.raises(Problem) as owner_only:
        await card("WORKSPACE_ARCHIVE")
    assert owner_only.value.code == "WORKSPACE_FORBIDDEN"
    with pytest.raises(Problem) as foreign_role:
        await card("WORKSPACE_AUDIT", foreign)
    assert foreign_role.value.code == "WORKSPACE_FORBIDDEN"
    changed = await c.put(
        f"/api/v1/workspaces/{ws}/members/{uid}", json={"role": "EDITOR", "status": "ACTIVE"}
    )
    assert changed.is_success, changed.text
    for name in (
        "AUTH_CREDENTIALS",
        "ENVIRONMENT",
        "CI_PLAN_TOKENS",
        "REPORT_EVIDENCE",
        "AI_PROVIDERS",
    ):
        with pytest.raises(Problem) as denied:
            await card(name)
        assert denied.value.code == "WORKSPACE_FORBIDDEN"
    assert (await card("HTTP_DATASET"))["capability"] == "HTTP_DATASET"
    assert (await c.delete(f"/api/v1/workspaces/{ws}")).is_success
    with pytest.raises(Problem) as archived:
        await card("FIXTURE")
    assert archived.value.code == "WORKSPACE_ARCHIVED"
    assert (await card("WORKSPACE_AUDIT"))["capability"] == "WORKSPACE_AUDIT"


async def test_reopening_saved_form_requires_original_actor_session_and_workspace(site):
    """Reopen a saved form after a normal model response.

    Verify that other editors in the same workspace, another session of the same employee, and other
    workspaces cannot borrow it.
    """

    c, _ = site
    c.timeout = httpx.Timeout(15)
    ws = await _scope(c)
    foreign = await workspace(c, "another")
    await new_member(c, ws, role="EDITOR")
    async with emulator() as model:
        path, _, _ = await conversation(c, ws, model)
        model.output = {
            "reply": "Review the fixture form.",
            "workspaceForm": {"capability": "FIXTURE"},
        }
        row = await submit(c, path, "Open the fixture editor")
        verified = f"{path}/{row['id']}/workspace-form"
        expected = {"type": "OPEN_WORKSPACE_FORM", "workspaceId": ws, "capability": "FIXTURE"}
        assert row["workspaceForm"] == expected
        assert (await c.get(verified)).json()["data"] == expected
        async with client(c, "member@example.com") as member:
            denied = await member.get(verified)
            assert denied.status_code == 404 and denied.json()["code"] == "AGENT_SESSION_NOT_FOUND"
        sibling = await _create(c, ws, "Different conversation")
        wrong_turn = await c.get(
            f"/api/v1/workspaces/{ws}/agent/sessions/{sibling['id']}/turns/{row['id']}/workspace-form"
        )
        assert wrong_turn.status_code == 404
        wrong_workspace = await c.get(verified.replace(ws, foreign))
        assert wrong_workspace.status_code == 404
        assert len(model.calls) == 1


async def test_form_receipts_follow_only_the_committed_actor_scope(site):
    """Ordinary edits, cross-workspace attempts, and failed requests produce no conversation receipts.

    After a real archive the result can still be checked in the same private history.
    """
    c, _ = site
    ws = await _scope(c)
    other = await workspace(c, "another")
    async with emulator() as model:
        path, _, _ = await conversation(c, ws, model)
        model.output = {
            "reply": "Review the archive form.",
            "workspaceForm": {"capability": "WORKSPACE_ARCHIVE"},
        }
        turn = await submit(c, path, "Show workspace archive settings")
        header = {"X-VeriQ-Agent-Form": turn["id"]}

        wrong = await c.delete(f"/api/v1/workspaces/{other}", headers=header)
        assert wrong.status_code == 404 and wrong.json()["code"] == "AGENT_FORM_NOT_FOUND"
        assert (await c.delete(f"/api/v1/workspaces/{other}")).is_success
        history = (await c.get(path)).json()["data"]["items"]
        assert "workspaceFormReceipts" not in history[-1]

        changed = await c.delete(f"/api/v1/workspaces/{ws}", headers=header)
        assert changed.is_success, changed.text
        history = (await c.get(path)).json()["data"]["items"]
        assert "workspaceForm" not in history[-1]
        validate_api("AgentTurnDTO", history[-1])
        (receipt,) = history[-1]["workspaceFormReceipts"]
        assert receipt["action"] == "workspace.archived"
        assert receipt["capability"] == "WORKSPACE_ARCHIVE"
        assert receipt["targetId"] == ws
        assert receipt["id"] and receipt["createdAt"]
