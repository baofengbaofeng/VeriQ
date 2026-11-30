"""Test approval durability, grants and business effects with real MySQL sessions."""

import asyncio
from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

import pytest

from test_auth import login, setup
from test_employee_oauth_http import oauth_deployment  # noqa: F401
from test_workspace import workspace

from veriq_server.auth.authorization import Permission, WorkspaceScope
from veriq_server.auth.oauth import OAuthIdentity
from veriq_server.db import McpOperation, User, Workspace, WorkspaceMember
from veriq_server.service import Problem, now
from veriq_server.services.mcp_approval import ApprovalBinding, ApprovalService
from veriq_server.services.mcp_operations import (
    ApprovalPolicy,
    ApprovalPreview,
    BusinessOperation,
    EmployeeCall,
)
from veriq_server.services.workspace import WorkspaceRepository


async def _authorize(session, user, args):
    await WorkspaceRepository(session, WorkspaceScope(args["workspaceId"])).authorize(
        user, Permission.EDIT, write=True
    )


async def _preview(session, call, args):
    row = await session.get(Workspace, args["workspaceId"])
    return ApprovalPreview(
        action="RENAME_WORKSPACE",
        summary="Rename workspace",
        diff=[
            {"path": "/name", "changeType": "UPDATE", "before": row.name, "after": args["name"]},
            {
                "path": "/private",
                "changeType": "UPDATE",
                "redacted": True,
                "before": "synthetic-private-before",
                "after": "synthetic-private-after",
            },
        ],
        reference_ids=[row.id],
        base_revisions={"name": row.name},
    )


async def _current(session, call, args, base):
    row = await session.get(Workspace, args["workspaceId"])
    return row.name == base["name"]


async def _execute(session, call, args):
    row = await session.get(Workspace, args["workspaceId"])
    row.name = args["name"]
    return {"targetId": row.id, "internal": "private-result"}


def _binding():
    return ApprovalBinding(
        name="prepare_test_rename",
        operation=BusinessOperation(
            operation_id="renameWorkspace",
            effect="approval",
            input_schema={
                "type": "object",
                "properties": {"workspaceId": {"type": "string"}, "name": {"type": "string"}},
                "required": ["workspaceId", "name"],
                "additionalProperties": False,
            },
            output_schema={},
            allowed_output_fields=frozenset(),
            authorize=_authorize,
            execute=_execute,
            mcp_eligible=True,
            approval=ApprovalPolicy(
                preview=_preview,
                is_current=_current,
                receipt_schema={
                    "type": "object",
                    "properties": {"targetId": {"type": "string"}},
                    "required": ["targetId"],
                    "additionalProperties": False,
                },
            ),
        ),
    )


@pytest.fixture
async def approval_setup(site):
    web, db = site
    await setup(web)
    await login(web)
    ws = await workspace(web, "approval")
    account = (await web.get("/api/v1/account")).json()["data"]
    async with db.sessions() as session:
        user = await session.get(WorkspaceMember, (ws, account["id"]))
        assert user.role == "OWNER"
        employee = await session.get(User, account["id"])
    identity = OAuthIdentity(
        employee.id,
        "employee",
        "original-grant",
        0,
        now() + timedelta(hours=2),
        "https://issuer.example",
        "test-client",
    )
    return db, EmployeeCall(employee, "request-1", identity), ws


async def _prepare(db, call, ws, binding, request_id, name="Updated"):
    async with db.sessions.begin() as session:
        return await ApprovalService(session, {binding.name: binding}).prepare_operation(
            call, binding, {"workspaceId": ws, "name": name}, request_id
        )


async def _approve(db, call, ws, binding, operation_id):
    async with db.sessions.begin() as session:
        service = ApprovalService(session, {binding.name: binding})
        view = await service.review_operation(call.user, ws, operation_id)
        payload_hash = view["payloadHash"]
        with pytest.raises(Problem, match="summary has changed"):
            await service.decide_operation(call.user, ws, operation_id, "APPROVE", "0" * 64)
        result = await service.decide_operation(
            call.user, ws, operation_id, "APPROVE", payload_hash
        )
        assert result["status"] == "APPROVED"


async def test_prepare_replay_requires_same_authorized_input(approval_setup):
    db, call, ws = approval_setup
    binding = _binding()
    request_id = str(uuid4())
    one = await _prepare(db, call, ws, binding, request_id)
    two = await _prepare(db, call, ws, binding, request_id.upper())
    assert one == two
    assert one["status"] == "PENDING_APPROVAL"
    with pytest.raises(Problem) as captured:
        await _prepare(db, call, ws, binding, request_id, "Changed input")
    assert captured.value.code == "IDEMPOTENCY_CONFLICT"
    other = replace(call, grant=replace(call.grant, grant_id="different-grant"))
    async with db.sessions() as session:
        with pytest.raises(Problem) as denied:
            await ApprovalService(session, {binding.name: binding}).get_operation(
                other, ws, one["operationId"]
            )
    assert denied.value.code == "OPERATION_NOT_FOUND"


async def test_concurrent_commits_and_applied_replay(approval_setup, monkeypatch):
    db, call, ws = approval_setup
    apply_count = 0

    async def execute(session, actor, args):
        nonlocal apply_count
        apply_count += 1
        await asyncio.sleep(0.05)
        return await _execute(session, actor, args)

    binding = _binding()
    binding = replace(binding, operation=replace(binding.operation, execute=execute))
    state = await _prepare(db, call, ws, binding, str(uuid4()))
    operation_id = state["operationId"]
    await _approve(db, call, ws, binding, operation_id)

    async def commit(bindings):
        async with db.sessions.begin() as session:
            return await ApprovalService(session, bindings).commit_operation(call, ws, operation_id)

    async with db.sessions() as session:
        assert (await session.get(Workspace, ws)).name != "Updated"
    variants = {binding.name: binding}
    result, duplicate = await asyncio.gather(commit(variants), commit(variants))
    assert apply_count == 1
    assert result == duplicate
    assert result["status"] == "APPLIED"
    assert result["receipt"] == {"targetId": ws}
    async with db.sessions.begin() as session:
        member = await session.get(WorkspaceMember, (ws, call.user.id))
        member.role = "VIEWER"

    async def later(_self):
        return now() + timedelta(minutes=31)

    monkeypatch.setattr(ApprovalService, "_clock", later)
    assert await commit({}) == result

    async def expired(_self):
        return now() + timedelta(days=8)

    with monkeypatch.context() as patch:
        patch.setattr(ApprovalService, "_clock", expired)
        with pytest.raises(Problem) as too_late:
            await commit({})
        assert too_late.value.code == "OPERATION_EXPIRED"
    async with db.sessions.begin() as session:
        await session.delete(await session.get(WorkspaceMember, (ws, call.user.id)))
    with pytest.raises(Problem) as captured:
        await commit({})
    assert captured.value.code == "WORKSPACE_FORBIDDEN"


async def test_binding_change_marks_unapplied_operation_stale(approval_setup):
    db, call, ws = approval_setup
    binding = _binding()
    state = await _prepare(db, call, ws, binding, str(uuid4()))
    operation_id = state["operationId"]
    await _approve(db, call, ws, binding, operation_id)
    incompatible = replace(binding, operation=replace(binding.operation, contract_version=2))
    async with db.sessions.begin() as session:
        service = ApprovalService(session, {binding.name: incompatible})
        assert (await service.get_operation(call, ws, operation_id))["status"] == "STALE"
    async with db.sessions.begin() as session:
        result = await ApprovalService(session, {binding.name: binding}).commit_operation(
            call, ws, operation_id
        )
        assert result["status"] == "STALE"
    async with db.sessions() as session:
        assert (await session.get(McpOperation, operation_id)).status == "STALE"
        assert (await session.get(Workspace, ws)).name != "Updated"


@pytest.fixture
def review_binding(monkeypatch):
    """装载可控操作以验证审阅入口，避免在默认目录暴露测试业务。"""
    from veriq_server import app

    binding = _binding()
    monkeypatch.setattr(
        app,
        "configured_approval_bindings",
        lambda _settings: {binding.name: binding},
        raising=False,
    )
    return binding


@pytest.mark.usefixtures("review_binding")
async def test_web_review_uses_cookie_csrf_and_preserves_business_state(approval_setup, site):
    from test_workspace import client, new_member

    db, call, ws = approval_setup
    web, _ = site
    binding = _binding()
    preview = await _prepare(db, call, ws, binding, str(uuid4()))
    endpoint = f"/api/v1/workspaces/{ws}/mcp-operations/{preview['operationId']}"
    body = await web.get(endpoint)
    assert body.status_code == 200, body.text
    details = body.json()["data"]
    assert details["diff"][0]["after"] == "Updated"
    assert details["diff"][1] == {"path": "/private", "changeType": "UPDATE", "redacted": True}
    assert "synthetic-private" not in body.text
    assert details["workspaceId"] == ws
    assert not {"args", "receipt", "grantKey"} & details.keys()
    rejected = await web.get(endpoint, headers={"Authorization": "Bearer test"})
    assert rejected.status_code == 401
    await new_member(web, ws, role="EDITOR")
    async with client(web, "member@example.com") as another:
        outsider = await another.get(endpoint)
        assert outsider.status_code == 404
    submitted = {"decision": "APPROVE", "payloadHash": details["payloadHash"]}
    invalid_csrf = await web.post(
        endpoint + "/decision",
        json=submitted,
        headers={
            "X-CSRF-Token": "bad",
        },
    )
    assert invalid_csrf.status_code == 403
    wrong_workspace = await workspace(web, "wrong-review")
    unrelated = await web.get(endpoint.replace(ws, wrong_workspace))
    assert unrelated.status_code == 404
    stale_hash = await web.post(endpoint + "/decision", json={**submitted, "payloadHash": "0" * 64})
    assert stale_hash.status_code == 409
    assert (await web.get(endpoint)).json()["data"]["status"] == "PENDING_APPROVAL"
    approved = await web.post(endpoint + "/decision", json=submitted)
    assert approved.status_code == 200, approved.text
    assert approved.json()["data"]["status"] == "APPROVED"
    assert (await web.get(f"/api/v1/workspaces/{ws}")).json()["data"]["name"] != "Updated"

    pending = await _prepare(db, call, ws, binding, str(uuid4()))
    expired_endpoint = f"/api/v1/workspaces/{ws}/mcp-operations/{pending['operationId']}"
    async with db.sessions.begin() as session:
        record = await session.get(McpOperation, pending["operationId"])
        record.expires_at = now() - timedelta(seconds=1)
    review = (await web.get(expired_endpoint)).json()["data"]
    assert review["status"] == "EXPIRED"
    late = await web.post(
        expired_endpoint + "/decision",
        json={"decision": "APPROVE", "payloadHash": review["payloadHash"]},
    )
    assert late.status_code == 200 and late.json()["data"]["status"] == "EXPIRED"


@pytest.mark.usefixtures("review_binding")
async def test_mcp_approval_roundtrip_rechecks_local_grant_at_commit(
    oauth_deployment,  # noqa: F811
    site,
    monkeypatch,
    review_binding,
):
    from test_employee_oauth_http import authorize
    from test_mcp_execution_queries import mcp_queries
    from veriq_server.mcp_api import dispatcher, http
    from veriq_server.mcp_api.approvals import APPROVAL_PREVIEW_SCHEMA, approval_operations
    from veriq_server.mcp_api.catalog import load_catalog, manifest_entries

    web, db = site
    _, owner = await authorize(web, oauth_deployment)
    ws = await workspace(web, "client-approval")
    workspace_args = {"workspaceId": ws}
    operation = replace(
        review_binding.operation,
        output_schema=APPROVAL_PREVIEW_SCHEMA,
        allowed_output_fields=frozenset(APPROVAL_PREVIEW_SCHEMA["properties"]),
    )
    manifests = [
        item for item in manifest_entries() if item["name"] in {"get_operation", "commit_operation"}
    ]
    manifests.append(
        {
            "name": review_binding.name,
            "description": "Test-only frozen rename",
            "operationId": operation.operation_id,
            "mode": "approval",
            "inputs": ["workspaceId", "clientRequestId", "name"],
            "outputFields": list(operation.output_schema["required"]),
        }
    )
    tools = load_catalog(manifests, [*approval_operations(), operation])
    monkeypatch.setattr(http, "configured_tools", lambda _settings: tools)

    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:

        async def prepare_and_approve(name):
            result = await call(
                review_binding.name, **workspace_args, name=name, clientRequestId=str(uuid4())
            )
            preview = result["data"]
            assert "synthetic-private" not in str(preview)
            assert preview["diff"][1] == {
                "path": "/private",
                "changeType": "UPDATE",
                "redacted": True,
            }
            args = {**workspace_args, "operationId": preview["operationId"]}
            assert preview["approvalUrl"].startswith(
                str(web.base_url).rstrip("/") + "/integrations/mcp/review?"
            )
            locked = await call("commit_operation", **args)
            assert locked["error"]["code"] == "APPROVAL_REQUIRED"
            path = f"/api/v1/workspaces/{ws}/mcp-operations/{preview['operationId']}"
            review = (await web.get(path)).json()["data"]
            approved = await web.post(
                path + "/decision",
                json={"decision": "APPROVE", "payloadHash": review["payloadHash"]},
            )
            assert approved.status_code == 200, approved.text
            assert (await call("get_operation", **args))["data"]["status"] == "APPROVED"
            return args

        args = await prepare_and_approve("First applied name")
        applied = (await call("commit_operation", **args))["data"]
        assert applied["receipt"] == {"targetId": ws}
        assert (await call("commit_operation", **args))["data"] == applied

        revoked_args = await prepare_and_approve("Should not be applied")
        before_lock = asyncio.Event()
        continue_call = asyncio.Event()
        original_lock = dispatcher.lock_installation

        async def pause_before_lock(session):
            before_lock.set()
            await continue_call.wait()
            return await original_lock(session)

        monkeypatch.setattr(dispatcher, "lock_installation", pause_before_lock)
        async with asyncio.TaskGroup() as tasks:
            pending = tasks.create_task(call("commit_operation", **revoked_args))
            try:
                await asyncio.wait_for(before_lock.wait(), timeout=10)
                revoked = await web.post("/api/v1/account/sessions/revoke", json={})
                assert revoked.status_code == 200, revoked.text
            finally:
                continue_call.set()
        assert pending.result()["error"]["code"] == "AUTHENTICATION_REQUIRED"
        async with db.sessions() as session:
            row = await session.get(Workspace, ws)
            assert row.name == "First applied name"


async def test_failed_business_effect_rolls_back_and_can_retry(approval_setup):
    db, call, ws = approval_setup
    binding = _binding()
    preview = await _prepare(db, call, ws, binding, str(uuid4()))
    operation_id = preview["operationId"]
    await _approve(db, call, ws, binding, operation_id)

    async def partial_effect(session, actor, args):
        await _execute(session, actor, args)
        await session.flush()
        raise Problem(429, "RUN_LIMIT", "Test saturated capacity")

    failing = replace(binding, operation=replace(binding.operation, execute=partial_effect))
    with pytest.raises(Problem) as failed:
        async with db.sessions.begin() as session:
            await ApprovalService(session, {binding.name: failing}).commit_operation(
                call, ws, operation_id
            )
    assert failed.value.code == "RUN_LIMIT"
    async with db.sessions.begin() as session:
        assert (await session.get(Workspace, ws)).name != "Updated"
        result = await ApprovalService(session, {binding.name: binding}).commit_operation(
            call, ws, operation_id
        )
        assert result["status"] == "APPLIED"
