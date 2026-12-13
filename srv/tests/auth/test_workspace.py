"""Verify single-use invitations, concurrent owner changes, cross-workspace access.

Post-archive restrictions through member sessions and the real database.
"""

import asyncio
from datetime import timedelta
from email import policy
from email.parser import BytesParser
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from employee_fixture import (
    accept as accept,
    client as client,
    invite as invite,
    login,
    new_member as new_member,
    setup,
    workspace as workspace,
)

from control_fixture import bind_loopback_sockets, listen_control
from srv.accounts.auth.authorization import (
    Actor,
    Authorization,
    Permission,
    WorkspaceScope,
)
from srv.accounts.models import EmployeePasswordRow
from srv.agent.models import FormReceiptRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.workspaces.models import InvitationRow, MemberRow
from srv.core.clock import now
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.config.settings import Settings


async def test_workspace_isolation_roles_archival_and_owner(site):
    """Switch between the workspace owner's and invited member's sessions, verifying the visible list.

    Cross-workspace access, role promotion, and post-archive write restrictions.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    other_ws = await workspace(c, "beta")
    uid = await new_member(c, ws)
    async with client(c, "member@example.com") as member:
        items = (await member.get("/api/v1/workspaces")).json()["data"]["items"]
        assert [row["id"] for row in items] == [ws]
        assert (await member.get(f"/api/v1/workspaces/{other_ws}")).status_code == 403
        assert (await member.get(f"/api/v1/workspaces/{other_ws}/members")).status_code == 403
        assert (
            await member.patch(f"/api/v1/workspaces/{ws}", json={"name": "Denied"})
        ).status_code == 403
        assert (
            await member.post(
                f"/api/v1/workspaces/{ws}/invitations",
                json={"email": "x@example.com", "role": "ADMIN"},
            )
        ).status_code == 403
    own = (await c.get("/api/v1/account")).json()["data"]["id"]
    route = f"/api/v1/workspaces/{ws}/members/{own}"
    assert (await c.delete(route)).status_code == 409
    assert (await c.put(route, json={"role": "VIEWER", "status": "ACTIVE"})).status_code == 409
    # The current owner first makes the member an ADMIN, then verifies the member's self-promotion to OWNER
    # and removal of the current owner both return 403.
    member_route = f"/api/v1/workspaces/{ws}/members/{uid}"
    assert (
        await c.put(member_route, json={"role": "ADMIN", "status": "ACTIVE"})
    ).status_code == 200
    async with client(c, "member@example.com") as member:
        assert (
            await member.put(member_route, json={"role": "OWNER", "status": "ACTIVE"})
        ).status_code == 403
        assert (await member.delete(route)).status_code == 403
    assert (await c.patch(f"/api/v1/workspaces/{ws}", json={"name": "Renamed"})).json()["data"][
        "name"
    ] == "Renamed"
    assert (await c.delete(f"/api/v1/workspaces/{ws}")).status_code == 200
    assert (await c.get(f"/api/v1/workspaces/{ws}")).json()["data"]["archived"] is True
    assert (
        await c.post(
            f"/api/v1/workspaces/{ws}/invitations",
            json={"email": "x@example.com", "role": "VIEWER"},
        )
    ).status_code == 409


async def test_workspace_role_policy_updates_effective_permissions_and_collection_scope(
    site,
):
    """A real workspace authorization update affects existing sessions.

    Both share the same permission rule with page listings.
    """
    c, _ = site
    await setup(c)
    await login(c)
    workspace_id = await workspace(c)
    await new_member(c, workspace_id, role="EDITOR")
    endpoint = f"/api/v1/workspaces/{workspace_id}"
    policy_endpoint = endpoint + "/role-policy"
    initial = await c.get(policy_endpoint)
    assert initial.status_code == 200, initial.text
    policy_state = initial.json()["data"]
    assert policy_state["version"] == 1
    assert policy_state["roles"] == policy_state["defaults"]

    async with client(c, "member@example.com") as member:
        assert (await member.get(policy_endpoint)).status_code == 403
        assert (await member.patch(endpoint, json={"name": "Denied"})).status_code == 403
        policy_state["roles"]["EDITOR"].append("manage_workspace")
        update = {"version": 1, "roles": policy_state["roles"]}
        response = await c.put(policy_endpoint, json=update)
        assert response.status_code == 200, response.text
        assert response.json()["data"]["version"] == 2
        capabilities = (await member.get(endpoint)).json()["data"]["permissions"]
        assert "manage_workspace" in capabilities
        assert (await member.patch(endpoint, json={"name": "Authorized"})).status_code == 200
        assert (await c.put(policy_endpoint, json=update)).status_code == 409

        update["version"] = 2
        update["roles"]["EDITOR"].remove("view")
        assert (await c.put(policy_endpoint, json=update)).status_code == 200
        assert (await member.get(endpoint)).status_code == 403
        page = (await member.get("/api/v1/workspaces?size=1")).json()["data"]
        assert (page["items"], page["total"]) == ([], 0)


async def test_workspace_policy_update_and_archive_routes(site):
    """Verify workspace operations, direct pagination, and permissions through real requests.

    Check same-transaction business audit as well.
    """

    c, _ = site
    assert (await setup(c)).status_code == 201
    assert (await login(c)).status_code == 200
    workspace_id = await workspace(c, "native_alpha")
    await workspace(c, "native_beta")
    assert (
        await c.post("/api/v1/workspaces", json={"key": "native_alpha", "name": "Duplicate"})
    ).json()["code"] == "WORKSPACE_KEY_EXISTS"
    second = (await c.get("/api/v1/workspaces?page=2&size=1&q=native_&role=OWNER")).json()["data"]
    assert (second["total"], second["items"][0]["key"]) == (2, "native_beta")
    detail = (await c.get(f"/api/v1/workspaces/{workspace_id}")).json()["data"]
    assert detail["id"] == workspace_id and "manage_role_policy" in detail["permissions"]
    grants = await c.get(f"/api/v1/workspaces/{workspace_id}/role-policy")
    assert grants.status_code == 200 and grants.json()["data"]["version"] == 1
    policy = grants.json()["data"]
    grants_endpoint = f"/api/v1/workspaces/{workspace_id}/role-policy"
    response = await c.put(grants_endpoint, json={"version": 1, "roles": policy["roles"]})
    assert response.status_code == 200 and response.json()["data"]["version"] == 2
    endpoint = f"/api/v1/workspaces/{workspace_id}"
    denied = await c.patch(endpoint, json={"name": "Denied"}, headers={"X-CSRF-Token": "invalid"})
    assert denied.status_code == 403 and denied.json()["code"] == "CSRF_FORBIDDEN"
    renamed = await c.patch(endpoint, json={"name": "Renamed"})
    assert renamed.status_code == 200 and renamed.json()["data"]["name"] == "Renamed"
    fake = await c.delete(endpoint, headers={"X-VeriQ-Agent-Form": str(uuid4())})
    assert fake.status_code == 404 and fake.json()["code"] == "AGENT_FORM_NOT_FOUND"
    assert (await c.delete(endpoint)).json()["data"] == {}
    assert (await c.get(endpoint)).json()["data"]["archived"] is True
    records = (await c.get(f"/api/v1/workspaces/{workspace_id}/audit")).json()["data"]["items"]
    assert {event["action"] for event in records} >= {
        "workspace.created",
        "workspace.updated",
        "workspace.role_policy_updated",
        "workspace.archived",
    }
    assert (await c.get("/api/v1/workspaces?page=1&page=2")).json()["code"] == "INVALID_FILTER"


async def test_native_workspace_rolls_back_when_domain_audit_fails(site, monkeypatch):
    """Force native business audit to fail; workspace and member writes must roll back.

    The independent HTTP result is still queryable.
    """
    from django.db import IntegrityError
    from srv.workspaces import workspace_drf

    def fail_domain_write(*args, **kwargs):
        raise IntegrityError("synthetic test failure")

    c, db = site
    await setup(c)
    await login(c)
    monkeypatch.setattr(workspace_drf, "record_workspace_audit", fail_domain_write)
    response = await c.post(
        "/api/v1/workspaces", json={"key": "rolled_back", "name": "Rolled back"}
    )
    assert (response.status_code, response.json()["code"]) == (409, "CONFLICT")
    result = (await c.get("/api/v1/workspaces?key=rolled_back")).json()["data"]
    assert (result["items"], result["total"]) == ([], 0)
    event = await AuditRow.objects.using(orm_alias(db.settings)).aget(
        business_id=response.headers["X-Request-Id"]
    )
    assert event.action == "http.cookie.409.post.workspaces"


async def test_native_workspace_directory_scopes_and_pages_mysql_queries(site):
    """After disabling the old GET, match case-insensitively by label.

    Restrict authorized members and invitations before pagination.
    """

    c, _ = site
    await setup(c)
    await login(c)
    first = await workspace(c, "directory_alpha")
    second = await workspace(c, "directory_beta")
    target = await new_member(c, first, role="VIEWER")
    await invite(c, first, "pending@example.com", role="EXECUTOR")
    await invite(c, second, "private@example.com", role="EXECUTOR")

    found = await c.get("/api/v1/workspaces", params={"q": "DIRECTORY_ALPHA"})
    assert found.status_code == 200, found.text
    assert [row["id"] for row in found.json()["data"]["items"]] == [first]

    path = f"/api/v1/workspaces/{first}"
    response = await c.get(path + "/members", params={"q": "查看者", "active": "true", "size": 1})
    assert response.status_code == 200, response.text
    assert [(row["userId"], row["role"]) for row in response.json()["data"]["items"]] == [
        (target, "VIEWER")
    ]
    page = (await c.get(path + "/members?page=3&size=1")).json()["data"]
    assert (page["total"], page["items"]) == (2, [])
    invitations = await c.get(path + "/invitations?status=PENDING&q=PENDING%40&role=EXECUTOR")
    assert invitations.status_code == 200, invitations.text
    assert [row["email"] for row in invitations.json()["data"]["items"]] == ["pending@example.com"]
    async with client(c, "member@example.com") as member:
        assert (await member.get(path + "/members")).status_code == 200
        assert (await member.get(path + "/invitations")).status_code == 403
        assert (await member.get(f"/api/v1/workspaces/{second}/members")).status_code == 403


async def test_native_workspace_mutations_keep_roles_and_audit_in_scope(site):
    """Verify member protection and invitation-revocation transaction behavior through real requests."""

    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    foreign = await workspace(c, "outside")
    target = await new_member(c, ws, role="VIEWER")
    await invite(c, ws, "pending@example.com", role="EDITOR")
    stem = f"/api/v1/workspaces/{ws}"
    item = (await c.get(stem + "/invitations?status=PENDING")).json()["data"]["items"][0]

    member = f"{stem}/members/{target}"
    updated = await c.put(member, json={"role": "EDITOR", "status": "ACTIVE"})
    assert updated.status_code == 200, updated.text
    assert updated.json()["data"]["role"] == "EDITOR"
    own = (await c.get("/api/v1/account")).json()["data"]["id"]
    assert (await c.delete(f"{stem}/members/{own}")).json()["code"] == "SELF_REMOVAL_FORBIDDEN"
    assert (
        await c.put(f"{stem}/members/{own}", json={"role": "VIEWER", "status": "ACTIVE"})
    ).json()["code"] == "LAST_OWNER"
    assert (
        await c.delete(f"/api/v1/workspaces/{foreign}/invitations/{item['id']}")
    ).status_code == 404
    assert (await c.delete(f"{stem}/invitations/{item['id']}")).status_code == 200
    assert (await c.delete(member)).status_code == 200
    assert (await c.delete(member)).json()["code"] == "MEMBER_NOT_FOUND"
    events = (await c.get(stem + "/audit")).json()["data"]["items"]
    assert {row["action"] for row in events} >= {
        "workspace.member_updated",
        "workspace.member_removed",
        "workspace.invitation_revoked",
    }


async def test_native_workspace_invites_bind_existing_and_new_accounts(site):
    """Native issuance and public acceptance preserve existing account binding.

    They also create the role and audit for a first-time user in the same transaction.
    """

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    response = await c.post(
        f"/api/v1/workspaces/{ws}/invitations",
        json={"email": "first@example.com", "role": "VIEWER", "sendEmail": True},
    )
    assert (response.status_code, response.json()["code"]) == (409, "SMTP_UNAVAILABLE")

    new_token = await invite(c, ws, "first@example.com")
    accepted = await accept(c, new_token, password="Long password 123!", displayName="First")
    assert accepted.status_code == 200, accepted.text
    user_id = accepted.json()["data"]["id"]
    assert (await accept(c, new_token)).json()["code"] == "INVALID_INVITATION"

    other_ws = await workspace(c, "other")
    matched = await invite(c, other_ws, "first@example.com", "EXECUTOR")
    assert (await accept(c, matched)).json()["code"] == "INVITATION_IDENTITY_MISMATCH"
    async with client(c, "first@example.com") as first:
        assert (await accept(first, matched, displayName="Changed")).json()[
            "code"
        ] == "EXISTING_ACCOUNT"
        assert (await accept(first, matched)).json()["data"]["id"] == user_id
    audits = AuditRow.objects.using(orm_alias(db.settings)).filter(
        actor_id=user_id, action="workspace.invitation_accepted"
    )
    assert {row.workspace_id async for row in audits} == {ws, other_ws}


@pytest.mark.parametrize("role", ["OWNER", "ADMIN"])
async def test_self_removal_is_rejected_even_with_another_owner(site, role):
    """Deleting one's own membership through a real authenticated session must be rejected.

    Even if the workspace has another owner, current identity protection cannot be bypassed.
    """
    c, db = site
    await setup(c)
    await login(c)
    owner = (await c.get("/api/v1/account")).json()["data"]["id"]
    ws = await workspace(c)
    uid = await new_member(c, ws, role="ADMIN")
    route = f"/api/v1/workspaces/{ws}/members/{uid}"
    if role == "OWNER":
        assert (await c.put(route, json={"role": role, "status": "ACTIVE"})).status_code == 200
    async with client(c, "member@example.com") as member:
        alias = orm_alias(db.settings)
        updates = AuditRow.objects.using(alias).filter(
            workspace_id=ws, target_id=uid, action="workspace.member_updated"
        )
        receipts = FormReceiptRow.objects.using(alias).filter(
            target_id=uid, action="workspace.member_updated"
        )
        before_receipts = await receipts.acount()
        before = await updates.acount()
        edited = await member.put(route, json={"role": "VIEWER", "status": "DISABLED"})
        assert (edited.status_code, edited.json()["code"]) == (409, "SELF_EDIT_FORBIDDEN")
        assert await updates.acount() == before
        assert await receipts.acount() == before_receipts
        response = await member.delete(route)
        assert response.status_code == 409
        assert response.json()["code"] == "SELF_REMOVAL_FORBIDDEN"
    alias = orm_alias(db.settings)
    members = MemberRow.objects.using(alias).filter(workspace_id=ws, user_id=uid)
    retained = await members.aget()
    assert (retained.role, retained.status) == (role, "ACTIVE")
    removals = AuditRow.objects.using(alias).filter(
        workspace_id=ws, target_id=uid, action="workspace.member_removed"
    )
    assert not await removals.aexists()
    assert (await c.delete(route)).status_code == 200
    assert not await members.aexists()
    assert (await removals.aget()).actor_id == owner


async def test_existing_account_invitation_never_resets_identity(site):
    """Have the inviter and an anonymous client try to accept the invitation for an existing account.

    The target account finally accepts, and the original credential and platform permission are verified.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    await c.post(
        "/api/v1/admin/users",
        json={
            "email": "inviter@example.com",
            "displayName": "Inviter",
            "password": "Long password 123!",
            "systemAdmin": False,
        },
    )
    async with client(c, "inviter@example.com") as inviter:
        private = await workspace(inviter, "private")
        token = await invite(inviter, private, "ADMIN@EXAMPLE.COM", "ADMIN")
        attack = await accept(
            inviter, token, password="Attacker password 123!", displayName="Attacker"
        )
        assert attack.status_code == 403
        assert (await accept(inviter, token)).status_code == 403
        async with httpx.AsyncClient(
            base_url=str(c.base_url), headers={"Origin": str(c.base_url).rstrip("/")}
        ) as anonymous:
            anonymous.headers["X-CSRF-Token"] = (await anonymous.get("/api/v1/setup")).json()[
                "data"
            ]["csrfToken"]
            assert (
                await accept(
                    anonymous,
                    token,
                    password="Attacker password 123!",
                    displayName="Attacker",
                )
            ).status_code == 401
        assert (await accept(c, token)).status_code == 200
        assert (await accept(c, token)).status_code == 400
        assert (await login(c, password="Attacker password 123!")).status_code == 401
        assert (await login(c)).status_code == 200
    admin = await EmployeePasswordRow.objects.using(orm_alias(db.settings)).aget(
        email="admin@example.com"
    )
    assert admin.display_name == "Administrator" and admin.system_admin
    # Create a user with platform-administration permission but not a member of this Workspace; their
    # independent session reading workspace details should return 403.
    await c.post(
        "/api/v1/admin/users",
        json={
            "email": "outsider@example.com",
            "displayName": "Outsider",
            "password": "Long password 123!",
            "systemAdmin": True,
        },
    )
    async with client(c, "outsider@example.com") as outsider:
        assert (await outsider.get(f"/api/v1/workspaces/{ws}")).status_code == 403


async def test_invite_expiry_replay_revocation_and_disabled_accounts(site):
    """Expire an invitation in the database and try accepting with a disabled account.

    Verify the management list exposes only public identifiers usable for revocation.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    uid = await new_member(c, ws)
    token = await invite(c, ws, "member@example.com")
    assert (await c.patch(f"/api/v1/admin/users/{uid}", json={"disabled": True})).status_code == 200
    assert (await accept(c, token)).status_code == 403
    token = await invite(c, ws, "expired@example.com")
    await (
        InvitationRow.objects.using(orm_alias(db.settings))
        .filter(token_hash=digest(token))
        .aupdate(expires_at=now() - timedelta(seconds=1))
    )
    assert (
        await accept(c, token, password="Long password 123!", displayName="Expired")
    ).status_code == 400
    page = (await c.get(f"/api/v1/workspaces/{ws}/invitations")).json()["data"]
    assert len(page["items"]) == 3
    assert all("invitationUrl" not in row and "token" not in row for row in page["items"])
    assert (
        await c.delete(f"/api/v1/workspaces/{ws}/invitations/{page['items'][-1]['id']}")
    ).status_code == 200
    assert (await accept(c, "invalid")).status_code == 400


async def test_concurrent_owner_removal_demotion_and_global_disable(site):
    """Submit member removal, role demotion, and global disable requests together.

    Verify that one enabled and active workspace owner remains after the transactions.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    uid = await new_member(c, ws)
    owner = (await c.get("/api/v1/account")).json()["data"]["id"]
    route = f"/api/v1/workspaces/{ws}/members"
    assert (
        await c.put(f"{route}/{uid}", json={"role": "OWNER", "status": "ACTIVE"})
    ).status_code == 200
    # Create another platform administrator who is not a member of this Workspace, and have their session
    # issue the global disable concurrently with member removal and owner demotion.
    r = await c.post(
        "/api/v1/admin/users",
        json={
            "email": "operator@example.com",
            "displayName": "Operator",
            "password": "Long password 123!",
            "systemAdmin": True,
        },
    )
    assert r.status_code == 201
    async with client(c, "operator@example.com") as operator:
        results = await asyncio.gather(
            c.delete(f"{route}/{uid}"),
            c.put(f"{route}/{owner}", json={"role": "VIEWER", "status": "ACTIVE"}),
            operator.patch(f"/api/v1/admin/users/{owner}", json={"disabled": True}),
        )
        # Demotion and disable target the same person; after the three concurrent requests, the database must
        # retain exactly one owner whose account is enabled and whose member status is ACTIVE.
        # If global disable commits first, the member request that acquires the lock afterward must end with a
        # revoked session.
        assert 1 <= sum(r.status_code == 200 for r in results) <= 2
        for response in results:
            assert response.status_code in {200, 401, 403, 409}
            if response.status_code == 401:
                assert results[2].status_code == 200
                assert response.json()["code"] == "AUTHENTICATION_REQUIRED"

    owners = MemberRow.objects.using(orm_alias(db.settings)).filter(
        workspace_id=ws, role="OWNER", status="ACTIVE", user__disabled=False
    )
    assert await owners.acount() == 1


async def test_disabled_owner_not_counted_and_disable_rejected(site):
    """Have a platform administrator outside the workspace request disabling the sole owner.

    The service must return the dedicated last-owner error.
    """
    c, _ = site
    await setup(c)
    await login(c)
    await workspace(c)
    own = (await c.get("/api/v1/account")).json()["data"]["id"]
    r = await c.post(
        "/api/v1/admin/users",
        json={
            "email": "operator@example.com",
            "displayName": "Operator",
            "password": "Long password 123!",
            "systemAdmin": True,
        },
    )
    assert r.status_code == 201
    async with client(c, "operator@example.com") as operator:
        r = await operator.patch(f"/api/v1/admin/users/{own}", json={"disabled": True})
        assert r.status_code == 409 and r.json()["code"] == "LAST_OWNER"


async def test_workspace_member_and_invite_pages_keep_limits_and_scope(site):
    """Verify workspace page numbers, invitation workspace isolation, and the single-page cap of three lists."""
    c, _ = site
    await setup(c)
    await login(c)
    ids = [await workspace(c, f"ws-{i}") for i in range(4)]
    page = (await c.get("/api/v1/workspaces?size=2")).json()["data"]
    assert [row["id"] for row in page["items"]] == ids[:2]
    tail = (await c.get("/api/v1/workspaces", params={"page": 2, "size": 2})).json()["data"]
    assert [row["id"] for row in tail["items"]] == ids[2:] and tail["totalPages"] == 2
    for i in range(3):
        await invite(c, ids[0], f"m{i}@example.com")
    page = (await c.get(f"/api/v1/workspaces/{ids[0]}/invitations?size=1")).json()["data"]
    assert len(page["items"]) == 1 and page["totalPages"] == 3
    other = (await c.get(f"/api/v1/workspaces/{ids[1]}/invitations", params={"page": 2})).json()[
        "data"
    ]
    assert other["items"] == [] and other["total"] == 0
    match = (
        await c.get(f"/api/v1/workspaces/{ids[0]}/invitations", params={"q": "m2@", "size": 1})
    ).json()["data"]
    assert [item["email"] for item in match["items"]] == ["m2@example.com"] and match["total"] == 1
    for path in [
        "/api/v1/workspaces",
        f"/api/v1/workspaces/{ids[0]}/members",
        f"/api/v1/workspaces/{ids[0]}/invitations",
    ]:
        assert (await c.get(path, params={"size": 101})).status_code == 400


async def test_scoped_policy_denies_foreign_references_and_private_dispatch():
    """Switch workspace scope with the same member identity, then iterate through public roles.

    Reference boundaries and internal dispatch permission must both be policy-checked.
    """
    scope = WorkspaceScope("alpha")
    actor = Actor("user", "alpha", "VIEWER")
    Authorization.require(actor, scope, Permission.VIEW)
    with pytest.raises(Problem) as denied:
        Authorization.require(actor, WorkspaceScope("beta"), Permission.VIEW)
    assert denied.value.status == 403
    with pytest.raises(Problem) as reference:
        Authorization.require_reference(scope, "beta")
    assert reference.value.code == "INVALID_REFERENCE"
    for role in ["OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"]:
        with pytest.raises(Problem):
            Authorization.require(Actor("user", "alpha", role), scope, Permission.PRIVATE_DISPATCH)


async def test_workspace_key_contract_accepts_full_length(site):
    """Create a resource through a public endpoint using a one-hundred-sixty-character workspace key.

    Verifying the persistence path supports the contract's maximum length.
    """
    c, _ = site
    await setup(c)
    await login(c)
    await workspace(c, "w" * 160)


async def test_workspace_key_conflict_retains_archived_keys(site):
    """After archiving a workspace, reuse the same business key to create one.

    Verifying the service retains the original key occupancy and returns the dedicated workspace-key conflict error.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    assert (await c.delete(f"/api/v1/workspaces/{ws}")).status_code == 200
    r = await c.post("/api/v1/workspaces", json={"key": "alpha", "name": "Duplicate"})
    assert r.status_code == 409 and r.json()["code"] == "WORKSPACE_KEY_EXISTS"


async def test_two_enabled_owners_cannot_both_be_disabled(site):
    """Have a third account concurrently disable two owners.

    One must return the last-owner error; query the final database state.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    own = (await c.get("/api/v1/account")).json()["data"]["id"]
    uid = await new_member(c, ws)
    assert (
        await c.put(
            f"/api/v1/workspaces/{ws}/members/{uid}",
            json={"role": "OWNER", "status": "ACTIVE"},
        )
    ).status_code == 200
    r = await c.post(
        "/api/v1/admin/users",
        json={
            "email": "operator@example.com",
            "displayName": "Operator",
            "password": "Long password 123!",
            "systemAdmin": True,
        },
    )
    assert r.status_code == 201
    async with client(c, "operator@example.com") as operator:
        results = await asyncio.gather(
            *[
                operator.patch(f"/api/v1/admin/users/{id}", json={"disabled": True})
                for id in [own, uid]
            ]
        )
        assert sorted(r.status_code for r in results) == [200, 409]
        assert next(r for r in results if r.status_code == 409).json()["code"] == "LAST_OWNER"

    owners = MemberRow.objects.using(orm_alias(db.settings)).filter(
        workspace_id=ws, role="OWNER", status="ACTIVE", user__disabled=False
    )
    assert await owners.acount() == 1


async def test_workspace_member_and_invitation_never_cross_space(site):
    """Read and modify members and invitations with known identifiers from another workspace.

    Verifying both public lists and single-item writes stay within the requested workspace.
    """
    c, db = site
    await setup(c)
    await login(c)
    a, b = await workspace(c), await workspace(c, "other")
    uid = await new_member(c, a)
    await invite(c, a, "future@example.com")
    invitation = (await c.get(f"/api/v1/workspaces/{a}/invitations")).json()["data"]["items"][0]
    members = (await c.get(f"/api/v1/workspaces/{b}/members")).json()["data"]
    assert uid not in {row["userId"] for row in members["items"]}
    invites = (await c.get(f"/api/v1/workspaces/{b}/invitations")).json()["data"]
    assert invitation["id"] not in {row["id"] for row in invites["items"]}
    assert (
        await c.delete(f"/api/v1/workspaces/{b}/invitations/{invitation['id']}")
    ).status_code == 404
    assert (
        await c.put(
            f"/api/v1/workspaces/{b}/members/{uid}",
            json={"role": "ADMIN", "status": "ACTIVE"},
        )
    ).status_code == 404


async def test_workspace_methods_reject_unsupported_verbs(site):
    """Send unsupported request methods to different paths such as the workspace collection, members, and invitations.

    Confirming routes uniformly return method-not-allowed.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    for method, path in [
        ("PUT", "/api/v1/workspaces"),
        ("PUT", f"/api/v1/workspaces/{ws}"),
        ("PATCH", f"/api/v1/workspaces/{ws}/members"),
        ("POST", f"/api/v1/workspaces/{ws}/members/{ws}"),
        ("GET", f"/api/v1/workspaces/{ws}/invitations/{ws}"),
    ]:
        assert (await c.request(method, path, json={})).status_code == 405


async def test_members_and_invitations_traverse_real_bounded_pages(site):
    """Write members and invitations exceeding one page.

    Verify newest-first order, the ID tie break, final page, and no duplicate entries.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    alias = orm_alias(db.settings)

    def seed_directory():
        users = EmployeePasswordRow.objects.using(alias)
        admin = users.get()
        created = now() + timedelta(seconds=1)
        for index in range(105):
            user_id = str(uuid4())
            email = f"m{index:03}@example.com"
            users.create(
                business_id=user_id,
                email=email,
                display_name=email,
                password_hash=admin.password_hash,
                disabled=index == 0,
                system_admin=False,
                created_at=created,
                created_by=admin.business_id,
                updated_by=admin.business_id,
            )
            MemberRow.objects.using(alias).create(
                workspace_id=ws,
                user_id=user_id,
                created_at=created,
                role="VIEWER",
                status="ACTIVE",
                created_by=admin.business_id,
                updated_by=admin.business_id,
            )
            InvitationRow.objects.using(alias).create(
                business_id=str(uuid4()),
                workspace_id=ws,
                email=email,
                role="VIEWER",
                token_hash=digest(str(uuid4())),
                expires_at=now() + timedelta(days=1),
                created_at=created,
                consumed=False,
                revoked=False,
                created_by=admin.business_id,
                updated_by=admin.business_id,
            )

        return admin.email

    admin_email = await run_orm_transaction(alias, seed_directory)
    for resource, total in [("members", 106), ("invitations", 105)]:
        route = f"/api/v1/workspaces/{ws}/{resource}"
        cap = (await c.get(route, params={"size": 100})).json()["data"]
        assert len(cap["items"]) == 100 and cap["total"] == total
        emails = []
        for number in range(1, (total + 8) // 9 + 1):
            page = (await c.get(route, params={"size": 9, "page": number})).json()["data"]
            assert 0 < len(page["items"]) <= 9 and page["total"] == total
            emails += [row["email"] for row in page["items"]]
        expected = [f"m{index:03}@example.com" for index in reversed(range(105))]
        if resource == "members":
            expected.append(admin_email)
        assert len(emails) == len(set(emails)) == total
        assert emails == expected
        assert [item["email"] for item in cap["items"]] == expected[:100]


async def test_invitation_concurrent_single_use_and_password_hashes(site):
    """Accept twice concurrently with the same invitation token.

    The database stores the password and token as digests, and only one acceptance succeeds.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    token = await invite(c, ws)
    results = await asyncio.gather(
        *[accept(c, token, password="Long password 123!", displayName="Member") for _ in range(2)]
    )
    assert sorted(r.status_code for r in results) == [200, 400]
    alias = orm_alias(db.settings)
    inv = await InvitationRow.objects.using(alias).aget()
    user = await EmployeePasswordRow.objects.using(alias).aget(email="member@example.com")
    assert inv.token_hash == digest(token) and token not in inv.token_hash
    assert inv.consumed and user.password_hash.startswith("$argon2id$") and not user.system_admin
    # The same invitation is accepted twice concurrently by the inviter's session; then read the current
    # account to confirm the session still uses the administrator identity that issued the invitation.
    assert (await c.get("/api/v1/account")).json()["data"]["email"] == "admin@example.com"


async def test_disabled_members_and_revoked_invites_cannot_authorize(site):
    """After disabling a workspace member, keep using the original session.

    Revoke an unconsumed invitation and verify neither access path authorizes.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    uid = await new_member(c, ws)
    assert (
        await c.put(
            f"/api/v1/workspaces/{ws}/members/{uid}",
            json={"role": "VIEWER", "status": "DISABLED"},
        )
    ).status_code == 200
    async with client(c, "member@example.com") as member:
        assert (await member.get(f"/api/v1/workspaces/{ws}")).status_code == 403
        assert (await member.get("/api/v1/workspaces")).json()["data"]["items"] == []
    token = await invite(c, ws, "revoked@example.com")
    invitations = (await c.get(f"/api/v1/workspaces/{ws}/invitations")).json()["data"]["items"]
    inv = next(i for i in invitations if i["email"] == "revoked@example.com")
    assert (await c.delete(f"/api/v1/workspaces/{ws}/invitations/{inv['id']}")).status_code == 200
    assert (
        await accept(c, token, password="Long password 123!", displayName="Revoked")
    ).status_code == 400


async def test_inactive_owner_does_not_count_as_successor(site):
    """Set another owner's membership status to disabled.

    Then verify last-owner protection through the demotion endpoint.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    own = (await c.get("/api/v1/account")).json()["data"]["id"]
    uid = await new_member(c, ws)
    route = f"/api/v1/workspaces/{ws}/members"
    assert (
        await c.put(f"{route}/{uid}", json={"role": "OWNER", "status": "ACTIVE"})
    ).status_code == 200
    assert (
        await c.put(f"{route}/{uid}", json={"role": "OWNER", "status": "DISABLED"})
    ).status_code == 200
    r = await c.put(f"{route}/{own}", json={"role": "VIEWER", "status": "ACTIVE"})
    assert r.status_code == 409 and r.json()["code"] == "LAST_OWNER"


async def test_globally_disabled_owner_does_not_count_as_successor(site):
    """Keep another owner's role in the workspace and disable their account separately.

    The last owner must still be unable to demote themselves.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    own = (await c.get("/api/v1/account")).json()["data"]["id"]
    uid = await new_member(c, ws)
    route = f"/api/v1/workspaces/{ws}/members"
    assert (
        await c.put(f"{route}/{uid}", json={"role": "OWNER", "status": "ACTIVE"})
    ).status_code == 200
    assert (await c.patch(f"/api/v1/admin/users/{uid}", json={"disabled": True})).status_code == 200
    r = await c.put(f"{route}/{own}", json={"role": "VIEWER", "status": "ACTIVE"})
    assert r.status_code == 409 and r.json()["code"] == "LAST_OWNER"


async def test_workspace_audit_preserves_scope_without_invitation_secrets(site):
    """After workspace creation, sending an invitation, and accepting it, query audit records.

    Verify the event total and each event's workspace identifier.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    await new_member(c, ws)
    query = AuditRow.objects.using(orm_alias(db.settings)).filter(action__startswith="workspace.")
    rows = [row async for row in query]
    assert len(rows) == 3
    assert all(row.has_workspace_id and row.workspace_id == ws for row in rows)


async def test_real_smtp_invitation_delivery_and_copyable_failure(site, caplog):
    """Receive a real invitation through a loopback mail server, then simulate a temporary delivery failure.

    Verifying the usable link in both cases and credential protection in logs.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    assert (
        await c.post(
            f"/api/v1/workspaces/{ws}/invitations",
            json={"email": "mail@example.com", "role": "VIEWER", "sendEmail": True},
        )
    ).status_code == 409
    messages = []
    failed = False

    async def smtp(reader, writer):
        if failed:
            writer.write(b"421 private-mail-error\r\n")
            await writer.drain()
            writer.close()
            await writer.wait_closed()
            return
        writer.write(b"220 local VeriQ test SMTP\r\n")
        await writer.drain()
        while line := await reader.readline():
            command = line.upper()
            if command.startswith((b"EHLO", b"HELO", b"MAIL FROM:", b"RCPT TO:")):
                writer.write(b"250 accepted\r\n")
            elif command.startswith(b"DATA"):
                writer.write(b"354 send message\r\n")
                await writer.drain()
                parts = []
                while (part := await reader.readline()) != b".\r\n":
                    assert part
                    parts.append(part)
                messages.append(b"".join(parts))
                writer.write(b"250 stored\r\n")
            elif command.startswith(b"QUIT"):
                writer.write(b"221 goodbye\r\n")
                await writer.drain()
                break
            else:
                writer.write(b"500 unsupported\r\n")
            await writer.drain()
        writer.close()
        await writer.wait_closed()

    listener = await asyncio.start_server(smtp, "127.0.0.1", 0)
    test_sockets = bind_loopback_sockets(0, "127.0.0.1")
    test_origin = f"http://127.0.0.1:{test_sockets[0].getsockname()[1]}"
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=test_origin,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        smtp_host="127.0.0.1",
        smtp_port=listener.sockets[0].getsockname()[1],
        smtp_from="sender@example.com",
        smtp_security="none",
    )
    try:
        async with (
            listen_control(settings, db, test_sockets),
            httpx.AsyncClient(
                base_url=settings.public_url, headers={"Origin": settings.public_url}
            ) as mail,
        ):
            mail.headers["X-CSRF-Token"] = (await mail.get("/api/v1/setup")).json()["data"][
                "csrfToken"
            ]
            await login(mail)
            r = await mail.post(
                f"/api/v1/workspaces/{ws}/invitations",
                json={"email": "mail@example.com", "role": "VIEWER", "sendEmail": True},
            )
            assert r.status_code == 201 and r.json()["data"]["delivery"] == "SENT"
            body = r.json()["data"]
            message = BytesParser(policy=policy.default).parsebytes(messages[0])
            assert (
                message["To"] == "mail@example.com"
                and message["Subject"] == "VeriQ Workspace invitation"
            )
            assert body["invitationUrl"] in message.get_content()
            token = parse_qs(urlsplit(body["invitationUrl"]).fragment)["token"][0]
            assert (
                await accept(
                    mail,
                    token,
                    password="Long password 123!",
                    displayName="Mail Member",
                )
            ).status_code == 200
            failed = True
            r = await mail.post(
                f"/api/v1/workspaces/{ws}/invitations",
                json={
                    "email": "failed@example.com",
                    "role": "VIEWER",
                    "sendEmail": True,
                },
            )
            assert r.status_code == 201 and r.json()["data"]["delivery"] == "FAILED"
            fallback = parse_qs(urlsplit(r.json()["data"]["invitationUrl"]).fragment)["token"][0]
            assert (
                await accept(
                    mail,
                    fallback,
                    password="Long password 123!",
                    displayName="Fallback",
                )
            ).status_code == 200
            assert (
                "private-mail-error" not in caplog.text
                and token not in caplog.text
                and fallback not in caplog.text
            )
    finally:
        listener.close()
        await listener.wait_closed()
