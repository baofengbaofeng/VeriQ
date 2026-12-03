"""Use real MySQL sessions to check approval records, employee authorization, cross-instance operation receipts.

Business transaction rollback on failure.
"""

from srv.mcp_api.models import McpReviewRow
from srv.operations.models import AuditRow
from srv.workspaces.models import MemberRow, WorkspaceRow
import asyncio
from dataclasses import replace
from datetime import timedelta
from importlib.util import find_spec
from threading import Event
from time import sleep
from uuid import uuid4

import pytest

from test_auth import login, setup
import test_employee_oauth_http
from test_mcp_execution_queries import mcp_queries
from test_workspace import client, new_member, workspace

from srv.config import routes as app
from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.oauth import OAuthIdentity
from srv.mcp_api import http
from srv.mcp_api.approval_orm import OrmApprovals
from srv.persistence import django_orm
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.mcp_api.approvals import APPROVAL_PREVIEW_SCHEMA, approval_operations
from srv.mcp_api.catalog import load_catalog, manifest_entries
from srv.core.clock import now
from srv.core.problem import Problem
from srv.mcp_api.approval_rules import ApprovalBinding
from srv.mcp_api.operations import (
    ApprovalAccess,
    ApprovalPreview,
    OrmApprovalOperation,
    OrmApprovalPolicy,
    OrmApprovalCall,
)

oauth_fixture = test_employee_oauth_http.oauth_fixture


def _workspace_row(call, args):
    from srv.workspaces.models import WorkspaceRow

    return WorkspaceRow.objects.using(call.alias).get(business_id=args["workspaceId"])


def _authorize(call, args):
    from srv.workspaces.services.access_orm import authorize_workspace_member

    authorize_workspace_member(
        call.alias, call.employee_id, args["workspaceId"], Permission.EDIT, write=True
    )


def _preview(call, args):
    row = _workspace_row(call, args)
    return ApprovalPreview(
        action="RENAME_WORKSPACE",
        summary="Rename workspace",
        diff=[
            {
                "path": "/name",
                "changeType": "UPDATE",
                "before": row.name,
                "after": args["name"],
            },
            {
                "path": "/private",
                "changeType": "UPDATE",
                "redacted": True,
                "before": "synthetic-private-before",
                "after": "synthetic-private-after",
            },
        ],
        reference_ids=[row.business_id],
        base_revisions={"name": row.name},
    )


def _current(call, args, base):
    return _workspace_row(call, args).name == base["name"]


def _execute(call, args):
    row = _workspace_row(call, args)
    row.name = args["name"]
    row.save(update_fields=["name"])
    return {"targetId": row.business_id, "internal": "private-result"}


def _binding():
    return ApprovalBinding(
        name="prepare_test_rename",
        operation=OrmApprovalOperation(
            operation_id="renameWorkspace",
            input_schema={
                "type": "object",
                "properties": {
                    "workspaceId": {"type": "string"},
                    "name": {"type": "string"},
                },
                "required": ["workspaceId", "name"],
                "additionalProperties": False,
            },
            output_schema={},
            allowed_output_fields=frozenset(),
            mcp_eligible=True,
            approval=OrmApprovalPolicy(
                authorize=_authorize,
                execute=_execute,
                preview=_preview,
                is_current=_current,
                access=lambda args: ApprovalAccess(permission=Permission.EDIT),
                receipt_schema={
                    "type": "object",
                    "properties": {"targetId": {"type": "string"}},
                    "required": ["targetId"],
                    "additionalProperties": False,
                },
            ),
        ),
    )


@pytest.fixture(name="approval_setup")
async def _approval_setup(site):
    """Create a dedicated workspace and query the actual owner.

    Return the same database, employee call context, and workspace identifier used by approval tests.
    """
    web, db = site
    await setup(web)
    await login(web)
    ws = await workspace(web, "approval")
    account = (await web.get("/api/v1/account")).json()["data"]
    alias = orm_alias(db.settings)
    member = await MemberRow.objects.using(alias).aget(
        workspace_id=ws, user_id=account["id"]
    )
    assert member.role == "OWNER"
    identity = OAuthIdentity(
        account["id"],
        "employee",
        "original-grant",
        0,
        now() + timedelta(hours=2),
        "https://issuer.example",
        "test-client",
    )
    return (
        db,
        OrmApprovalCall(
            orm_alias(db.settings), account["id"], identity, db, lambda _: None
        ),
        ws,
    )


async def _action(call, bindings, method, *args):
    return await run_orm_transaction(
        call.alias,
        lambda: getattr(OrmApprovals(call, bindings), method)(*args),
        lock_installation=True,
    )


def _operation_args(ws, operation_id):
    return {"workspaceId": ws, "operationId": operation_id}


async def _prepare(approval_setup, binding, request_id, *, name="Updated"):
    _, call, ws = approval_setup
    return await _action(
        call,
        {binding.name: binding},
        "prepare",
        binding.name,
        {"workspaceId": ws, "name": name},
        request_id,
    )


async def _approve(call, ws, operation_id):
    """Set a completed web decision for direct-transaction cases.

    Real decision permissions, digests, and failure rollback are verified by HTTP cases.
    """
    from srv.mcp_api.models import McpReviewRow

    def approve():
        row = McpReviewRow.objects.using(call.alias).get(
            business_id=operation_id, workspace_id=ws, employee_id=call.employee_id
        )
        assert row.status == "PENDING_APPROVAL"
        row.status = "APPROVED"
        row.decided_at = now()
        row.has_decided_at = True
        row.save(update_fields=["status", "decided_at", "has_decided_at"])

    await run_orm_transaction(call.alias, approve, lock_installation=True)


async def test_prepare_replay_requires_same_authorized_input(approval_setup):
    """Replay the prepare operation with the same request identifier in different case.

    Then verify that changed input or a different grant cannot obtain the original operation.
    """
    db, call, ws = approval_setup
    binding = _binding()
    request_id = str(uuid4())
    one = await _prepare(approval_setup, binding, request_id)
    two = await _prepare(approval_setup, binding, request_id.upper())
    assert one == two
    assert one["status"] == "PENDING_APPROVAL"
    with pytest.raises(Problem) as captured:
        await _prepare(approval_setup, binding, request_id, name="Changed input")
    assert captured.value.code == "IDEMPOTENCY_CONFLICT"
    other = replace(call, grant=replace(call.grant, grant_id="different-grant"))
    with pytest.raises(Problem) as denied:
        await _action(
            other,
            {binding.name: binding},
            "get",
            _operation_args(ws, one["operationId"]),
        )
    assert denied.value.code == "OPERATION_NOT_FOUND"


async def test_concurrent_commits_and_applied_replay(approval_setup, monkeypatch):
    """Submit the same approval concurrently and verify the business effect executes only once.

    Then check that the old receipt is constrained by current workspace permission and retention period.
    """
    db, call, ws = approval_setup
    apply_count = 0

    def execute(actor, args):
        nonlocal apply_count
        apply_count += 1
        sleep(0.05)
        return _execute(actor, args)

    binding = _binding()
    binding = replace(
        binding,
        operation=replace(
            binding.operation,
            approval=replace(binding.operation.approval, execute=execute),
        ),
    )
    state = await _prepare(approval_setup, binding, str(uuid4()))
    operation_id = state["operationId"]
    await _approve(call, ws, operation_id)

    async def commit(bindings):
        return await _action(
            call, bindings, "commit", _operation_args(ws, operation_id)
        )

    workspace_row = await WorkspaceRow.objects.using(orm_alias(db.settings)).aget(
        business_id=ws
    )
    assert workspace_row.name != "Updated"
    variants = {binding.name: binding}
    result, duplicate = await asyncio.gather(commit(variants), commit(variants))
    assert apply_count == 1
    assert result == duplicate
    assert result["status"] == "APPLIED"
    assert result["receipt"] == {"targetId": ws}
    members = MemberRow.objects.using(call.alias).filter(
        workspace_id=ws, user_id=call.employee_id
    )
    await members.aupdate(role="VIEWER")

    def later(_self):
        return now() + timedelta(minutes=31)

    monkeypatch.setattr(OrmApprovals, "_clock", later)
    assert await commit({}) == result

    def expired(_self):
        return now() + timedelta(days=8)

    with monkeypatch.context() as patch:
        patch.setattr(OrmApprovals, "_clock", expired)
        with pytest.raises(Problem) as too_late:
            await commit({})
        assert too_late.value.code == "OPERATION_EXPIRED"
    await members.adelete()
    with pytest.raises(Problem) as captured:
        await commit({})
    assert captured.value.code == "WORKSPACE_FORBIDDEN"


@pytest.mark.parametrize("method", ["get", "commit"])
async def test_incompatible_mcp_binding_preserves_approved_operation(
    approval_setup, method
):
    """When a node with a different contract version reads or commits an approved operation, return a retryable error.

    The original published version can still apply the same frozen request.
    """
    db, call, ws = approval_setup
    binding = _binding()
    state = await _prepare(approval_setup, binding, str(uuid4()))
    operation_id = state["operationId"]
    await _approve(call, ws, operation_id)
    incompatible = replace(
        binding, operation=replace(binding.operation, contract_version=2)
    )
    with pytest.raises(Problem) as unavailable:
        await _action(
            call,
            {binding.name: incompatible},
            method,
            _operation_args(ws, operation_id),
        )
    assert unavailable.value.status == 503
    assert unavailable.value.code == "OPERATION_BINDING_UNAVAILABLE"
    row = await McpReviewRow.objects.using(call.alias).aget(business_id=operation_id)
    assert row.status == "APPROVED"
    workspace_row = await WorkspaceRow.objects.using(orm_alias(db.settings)).aget(
        business_id=ws
    )
    assert workspace_row.name != "Updated"
    result = await _action(
        call, {binding.name: binding}, "commit", _operation_args(ws, operation_id)
    )
    assert result["status"] == "APPLIED"


@pytest.mark.parametrize("method", ["GET", "POST"])
async def test_web_node_without_binding_preserves_pending_operation(
    approval_setup, site, method
):
    """When a web node missing the extension alias reads or decides a pending operation.

    Both entry points must retain the shared record for the correct node to continue.
    """
    db, call, ws = approval_setup
    web, _ = site
    binding = _binding()
    operation_id = (await _prepare(approval_setup, binding, str(uuid4())))[
        "operationId"
    ]
    operations = McpReviewRow.objects.using(call.alias)
    payload_hash = (await operations.aget(business_id=operation_id)).payload_hash
    endpoint = f"/api/v1/workspaces/{ws}/mcp-operations/{operation_id}"
    response = (
        await web.get(endpoint)
        if method == "GET"
        else await web.post(
            endpoint + "/decision",
            json={"decision": "APPROVE", "payloadHash": payload_hash},
        )
    )
    assert response.status_code == 503, response.text
    assert response.json()["code"] == "OPERATION_BINDING_UNAVAILABLE"
    assert (
        await operations.aget(business_id=operation_id)
    ).status == "PENDING_APPROVAL"
    await _approve(call, ws, operation_id)
    result = await _action(
        call, {binding.name: binding}, "commit", _operation_args(ws, operation_id)
    )
    assert result["status"] == "APPLIED"


@pytest.mark.parametrize(
    ("original", "expected"), [("PENDING_APPROVAL", "EXPIRED"), ("STALE", "STALE")]
)
async def test_retired_binding_preserves_expiry_and_terminal_history(
    approval_setup, original, expected
):
    """After removing the manifest binding, pending records still expire normally by the database clock.

    Historical invalid records keep their original terminal state and readability.
    """
    db, call, ws = approval_setup
    preview = await _prepare(approval_setup, _binding(), str(uuid4()))
    operation_id = preview["operationId"]
    operations = McpReviewRow.objects.using(call.alias).filter(business_id=operation_id)
    await operations.aupdate(status=original, expires_at=now() - timedelta(seconds=1))
    result = await _action(call, {}, "get", _operation_args(ws, operation_id))
    assert result["status"] == expected
    assert (await operations.aget()).status == expected


@pytest.fixture(name="review_binding")
def _review_binding(monkeypatch):
    """Load controllable approval operations only in the web service started by this case.

    Leaving the default tool catalog to be verified independently by the production contract.
    """
    binding = _binding()
    monkeypatch.setattr(
        app,
        "configured_approval_bindings",
        lambda _settings: {binding.name: binding},
        raising=False,
    )
    return binding


@pytest.mark.usefixtures("review_binding")
async def test_web_review_uses_cookie_csrf_and_preserves_business_state(
    approval_setup, site, monkeypatch
):
    """Verify the review summary, workspace permission, and CSRF checks from the browser, and confirm approval.

    Expiry do not directly write business state.
    """
    db, _, ws = approval_setup
    web, _ = site
    binding = _binding()
    preview = await _prepare(approval_setup, binding, str(uuid4()))
    endpoint = f"/api/v1/workspaces/{ws}/mcp-operations/{preview['operationId']}"
    body = await web.get(endpoint)
    assert body.status_code == 200, body.text
    details = body.json()["data"]
    assert details["diff"][0]["after"] == "Updated"
    assert details["diff"][1] == {
        "path": "/private",
        "changeType": "UPDATE",
        "redacted": True,
    }
    assert "synthetic-private" not in body.text
    assert details["workspaceId"] == ws
    assert not {"args", "receipt", "grantKey"} & details.keys()
    rejected = await web.get(endpoint, headers={"Authorization": "Bearer test"})
    assert rejected.status_code == 401
    assert rejected.json()["code"] == "WEB_SESSION_REQUIRED"
    await new_member(web, ws, role="EDITOR")
    async with client(web, "member@example.com") as another:
        outsider = await another.get(endpoint)
        assert outsider.status_code == 404
    submitted = {"decision": "APPROVE", "payloadHash": details["payloadHash"]}
    rejected_csrf = await web.post(
        endpoint + "/decision",
        json=submitted,
        headers={
            "Authorization": "Bearer test",
            "Origin": "https://not-origin.example",
            "X-CSRF-Token": "bad",
        },
    )
    assert rejected_csrf.status_code == 403
    assert rejected_csrf.json()["code"] == "CSRF_FORBIDDEN"
    rejected_bearer = await web.post(
        endpoint + "/decision",
        json=submitted,
        headers={
            "Authorization": "Bearer test",
            "Origin": "https://not-origin.example",
        },
    )
    assert rejected_bearer.status_code == 401
    assert rejected_bearer.json()["code"] == "WEB_SESSION_REQUIRED"
    invalid_csrf = await web.post(
        endpoint + "/decision",
        json=submitted,
        headers={
            "X-CSRF-Token": "bad",
        },
    )
    assert invalid_csrf.status_code == 403
    wrong_origin = await web.post(
        endpoint + "/decision",
        json=submitted,
        headers={"Origin": "https://not-origin.example"},
    )
    assert (
        wrong_origin.status_code == 403
        and wrong_origin.json()["code"] == "ORIGIN_FORBIDDEN"
    )
    wrong_workspace = await workspace(web, "wrong-review")
    unrelated = await web.get(endpoint.replace(ws, wrong_workspace))
    assert unrelated.status_code == 404
    stale_hash = await web.post(
        endpoint + "/decision", json={**submitted, "payloadHash": "0" * 64}
    )
    assert stale_hash.status_code == 409
    assert (await web.get(endpoint)).json()["data"]["status"] == "PENDING_APPROVAL"
    if find_spec("MySQLdb") is not None:
        from srv.mcp_api import review_drf

        def fail_domain_audit(*args, **kwargs):
            raise RuntimeError("Synthetic approval audit write failure")

        with monkeypatch.context() as patch:
            patch.setattr(review_drf, "record_workspace_audit", fail_domain_audit)
            failed = await web.post(endpoint + "/decision", json=submitted)
            assert failed.status_code == 500
        unchanged = await McpReviewRow.objects.using(orm_alias(db.settings)).aget(
            business_id=preview["operationId"]
        )
        assert unchanged.status == "PENDING_APPROVAL" and not unchanged.has_decided_at
    approved = await web.post(endpoint + "/decision", json=submitted)
    assert approved.status_code == 200, approved.text
    assert approved.json()["data"]["status"] == "APPROVED"
    repeated = await web.post(endpoint + "/decision", json=submitted)
    assert repeated.json()["data"] == approved.json()["data"]
    conflict = await web.post(
        endpoint + "/decision", json={**submitted, "decision": "REJECT"}
    )
    assert (
        conflict.status_code == 409
        and conflict.json()["code"] == "OPERATION_ALREADY_DECIDED"
    )
    events = AuditRow.objects.using(orm_alias(db.settings)).filter(
        action="mcp.operation_approved",
        workspace_id=ws,
        target_id=preview["operationId"],
        actor_id=approval_setup[1].employee_id,
    )
    assert await events.acount() == 1
    assert (await web.get(f"/api/v1/workspaces/{ws}")).json()["data"][
        "name"
    ] != "Updated"

    pending = await _prepare(approval_setup, binding, str(uuid4()))
    expired_endpoint = (
        f"/api/v1/workspaces/{ws}/mcp-operations/{pending['operationId']}"
    )
    await McpReviewRow.objects.using(orm_alias(db.settings)).filter(
        business_id=pending["operationId"]
    ).aupdate(expires_at=now() - timedelta(seconds=1))
    review = (await web.get(expired_endpoint)).json()["data"]
    assert review["status"] == "EXPIRED"
    late = await web.post(
        expired_endpoint + "/decision",
        json={"decision": "APPROVE", "payloadHash": review["payloadHash"]},
    )
    assert late.status_code == 200 and late.json()["data"]["status"] == "EXPIRED"


@pytest.mark.usefixtures("review_binding")
async def test_mcp_approval_roundtrip_rechecks_local_grant_at_commit(
    oauth_deployment,
    site,
    monkeypatch,
    review_binding,
):
    """Compare web approval and tool-commit states.

    Verifying that the employee's local grant is checked again at the commit boundary and constrains the final result.
    """
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    ws = await workspace(web, "client-approval")
    workspace_args = {"workspaceId": ws}
    operation = replace(
        review_binding.operation,
        output_schema=APPROVAL_PREVIEW_SCHEMA,
        allowed_output_fields=frozenset(APPROVAL_PREVIEW_SCHEMA["properties"]),
    )
    manifests = [
        item
        for item in manifest_entries()
        if item["name"] in {"get_operation", "commit_operation"}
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
                review_binding.name,
                **workspace_args,
                name=name,
                clientRequestId=str(uuid4()),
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
        before_lock = Event()
        continue_call = Event()
        original_lock = django_orm.lock_native_installation

        def pause_before_lock(alias, *, nowait=False):
            before_lock.set()
            assert continue_call.wait(10)
            return original_lock(alias, nowait=nowait)

        monkeypatch.setattr(django_orm, "lock_native_installation", pause_before_lock)
        async with asyncio.TaskGroup() as tasks:
            pending = tasks.create_task(call("commit_operation", **revoked_args))
            try:
                assert await asyncio.to_thread(before_lock.wait, 10)
                revoked = await web.post("/api/v1/account/sessions/revoke", json={})
                assert revoked.status_code == 200, revoked.text
            finally:
                continue_call.set()
        assert pending.result()["error"]["code"] == "AUTHENTICATION_REQUIRED"
        row = await WorkspaceRow.objects.using(orm_alias(db.settings)).aget(
            business_id=ws
        )
        assert row.name == "First applied name"


async def test_failed_business_effect_rolls_back_and_can_retry(approval_setup):
    """Make approval execution fail after writing, verify the original business value is restored by the transaction.

    Confirm a later commit with the same approval record can still succeed.
    """
    db, call, ws = approval_setup
    binding = _binding()
    preview = await _prepare(approval_setup, binding, str(uuid4()))
    operation_id = preview["operationId"]
    await _approve(call, ws, operation_id)

    def partial_effect(actor, args):
        _execute(actor, args)
        raise Problem(429, "RUN_LIMIT", "Test saturated capacity")

    failed_policy = replace(binding.operation.approval, execute=partial_effect)
    failing = replace(
        binding, operation=replace(binding.operation, approval=failed_policy)
    )
    with pytest.raises(Problem) as failed:
        await _action(
            call, {binding.name: failing}, "commit", _operation_args(ws, operation_id)
        )
    assert failed.value.code == "RUN_LIMIT"
    workspace_row = await WorkspaceRow.objects.using(orm_alias(db.settings)).aget(
        business_id=ws
    )
    assert workspace_row.name != "Updated"
    result = await _action(
        call, {binding.name: binding}, "commit", _operation_args(ws, operation_id)
    )
    assert result["status"] == "APPLIED"
