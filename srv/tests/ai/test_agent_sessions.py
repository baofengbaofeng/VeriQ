"""Verify conversation ownership, archival, page queries, and Provider settings.

Use real HTTP employee sessions and MySQL.
"""

from datetime import datetime, timedelta
from uuid import uuid4

from employee_fixture import login, setup
from test_generation import provider_config
from employee_fixture import client, new_member, workspace

from django.db import connections

from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.core.clock import now
from srv.ai.services.ai import AGENT_PURPOSE


async def _scope(c):
    assert (await setup(c)).status_code == 201
    assert (await login(c)).status_code == 200
    return await workspace(c)


def _agent(workspace_id):
    return f"/api/v1/workspaces/{workspace_id}/agent"


async def _create(c, workspace_id, title):
    response = await c.post(_agent(workspace_id) + "/sessions", json={"title": title})
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def _provider(c, workspace_id, **updates):
    config = provider_config("https://api.openai.com/v1", **updates)
    route = f"/api/v1/workspaces/{workspace_id}/ai/providers"
    result = await c.post(route, json=config)
    assert result.status_code == 201, result.text
    return result.json()["data"]["id"], route, config


async def test_native_conversation_crud_preserves_private_history(site):
    """Verify private session creation, direct paging, detail, renaming, and archival.

    Use the production Django entry point and check that reads always preserve the same session ownership.
    """

    c, _ = site
    workspace_id = await _scope(c)
    await new_member(c, workspace_id, role="EDITOR")
    collection = _agent(workspace_id) + "/sessions"
    older = await _create(c, workspace_id, "Private first")
    later = await _create(c, workspace_id, "Private second")
    page = (await c.get(collection, params={"q": "PRIVATE", "page": 2, "size": 1})).json()["data"]
    assert (page["total"], page["items"]) == (2, [older])
    route = f"{collection}/{later['id']}"
    assert (await c.get(route)).json()["data"] == later
    renamed = await c.patch(route, json={"title": "  Locked title "})
    assert renamed.json()["data"]["title"] == "Locked title"
    async with client(c, "member@example.com") as other:
        assert (await other.get(route)).status_code == 404
        assert (await other.delete(route)).status_code == 404
    assert (await c.delete(route)).status_code == 200
    archived = (await c.get(collection, params={"archived": "true"})).json()["data"]
    assert [row["id"] for row in archived["items"]] == [later["id"]]


async def test_session_creation_archival_and_retained_history(site):
    """After creation, read the same session with an independent login.

    Archival still allows viewing history but removes it from the default list, and repeated archival does
    not change persisted results.
    """
    # Read the session with a second real login cookie for the same employee, proving storage is not
    # bound to a single browser state or a one-time identity credential.
    c, _ = site
    workspace_id = await _scope(c)
    created = await _create(c, workspace_id, "Login regression")
    assert created["title"] == "Login regression"
    assert created["workspaceId"] == workspace_id
    assert created["archived"] is False
    collection = _agent(workspace_id) + "/sessions"
    route = f"{collection}/{created['id']}"
    async with client(c, "admin@example.com") as another_client:
        assert (await another_client.get(route)).json()["data"] == created
        assert (await another_client.get(route + "/turns")).json()["data"] == {
            "items": [],
            "page": 1,
            "size": 25,
            "total": 0,
            "totalPages": 0,
        }
        assert (await another_client.delete(route)).status_code == 200

    # After archiving, the first client replays the same request; the workspace can still read real
    # history through the detail while the default active list no longer keeps the entry.
    assert (await c.delete(route)).status_code == 200
    assert (await c.get(route)).json()["data"] == {**created, "archived": True}
    assert (await c.get(route + "/turns")).json()["data"]["items"] == []
    assert (await c.get(collection)).json()["data"]["items"] == []
    archived = await c.get(collection, params={"archived": "true"})
    assert archived.json()["data"]["items"] == [{**created, "archived": True}]
    rejected = await c.post(route + "/turns", json={"requestId": str(uuid4()), "text": "Hello"})
    assert (rejected.status_code, rejected.json()["code"]) == (409, "AGENT_SESSION_ARCHIVED")


async def test_member_and_workspace_scopes_protect_private_sessions(site):
    """The workspace owner and the session creator still have their own private histories.

    Even knowing the full identifier, they cannot view or archive each other's content.
    """
    # Keep valid membership in both workspaces so cross-workspace denial can only come from the session
    # ownership check; then try another employee's session within the same workspace.
    c, _ = site
    workspace_id = await _scope(c)
    other_id = await workspace(c, "beta")
    member_id = await new_member(c, workspace_id, role="EDITOR")
    created = await _create(c, workspace_id, "Owner conversation")
    assert (await c.get(_agent(other_id) + f"/sessions/{created['id']}")).status_code == 404
    collection = _agent(workspace_id) + "/sessions"
    route = f"{collection}/{created['id']}"
    async with client(c, "member@example.com") as member:
        own = await _create(member, workspace_id, "Member conversation")
        result = await member.get(collection)
        assert [item["id"] for item in result.json()["data"]["items"]] == [own["id"]]
        for url in (route, route + "/turns"):
            response = await member.get(url)
            assert (response.status_code, response.json()["code"]) == (
                404,
                "AGENT_SESSION_NOT_FOUND",
            )
        assert (await member.delete(route)).status_code == 404
        rejected = await member.post(
            route + "/turns", json={"requestId": str(uuid4()), "text": "Hello"}
        )
        assert rejected.status_code == 404
        assert (await member.post(f"{route}/turns/{uuid4()}/confirm")).status_code == 404
        assert (await c.get(f"{collection}/{own['id']}")).status_code == 404
        # First prove the member's own session exists, then revoke membership; the retained login cookie
        # cannot continue authorizing reads of the revoked workspace.
        revoked = await c.delete(f"/api/v1/workspaces/{workspace_id}/members/{member_id}")
        assert revoked.status_code == 200
        assert (await member.get(f"{collection}/{own['id']}")).status_code == 403

    bearer = await c.get(route, headers={"Authorization": "Bearer invalid"})
    assert bearer.status_code == 401


async def test_session_pages_scope_employee_workspace_and_archived_filter(site):
    """Return current employee and workspace sessions in reverse creation order.

    Archived filtering, explicit page numbers, and matching totals all reuse the same authorization scope.
    """
    c, _ = site
    workspace_id = await _scope(c)
    other_id = await workspace(c, "beta")
    await new_member(c, workspace_id)
    sessions = [await _create(c, workspace_id, str(n)) for n in range(3)]
    route = _agent(workspace_id) + "/sessions"
    page = (await c.get(route, params={"size": 1})).json()["data"]
    assert page["items"] == [sessions[-1]]
    assert page["total"] == 3 and page["totalPages"] == 3
    last = (await c.get(route, params={"size": 1, "page": 3})).json()["data"]
    assert last["items"] == sessions[:1]
    for target, params in ((_agent(other_id) + "/sessions", {}), (route, {"archived": "true"})):
        scoped = (await c.get(target, params={"size": 1, **params})).json()["data"]
        assert scoped["items"] == [] and scoped["total"] == 0
    async with client(c, "member@example.com") as member:
        scoped = (await member.get(route)).json()["data"]
        assert scoped["items"] == [] and scoped["total"] == 0


async def test_provider_settings_prefer_explicit_and_inherit_when_cleared(site):
    """The workspace initially does not depend on a model.

    A bound dedicated Provider takes precedence, clearing inherits the default, and ordinary members can
    view resolution status but not write.
    """
    c, _ = site
    workspace_id = await _scope(c)
    route = _agent(workspace_id) + "/settings"
    empty = {
        "defaultProviderId": None,
        "agentProviderId": None,
        "resolvedProviderId": None,
        "providerStatus": "UNCONFIGURED",
    }
    response = await c.get(route)
    assert response.status_code == 200, response.text
    assert response.json()["data"] == empty
    # Configure different default and dedicated identifiers, checking dedicated precedence, fallback on
    # clearing, and that no other existing provider fields, including key configuration, are exposed.
    default, _, _ = await _provider(c, workspace_id)
    dedicated, _, _ = await _provider(c, workspace_id)
    selected = {"defaultProviderId": default, "agentProviderId": dedicated}
    ready = {**selected, "resolvedProviderId": dedicated, "providerStatus": "READY"}
    configured = await c.put(route, json=selected)
    assert configured.status_code == 200, configured.text
    assert configured.json()["data"] == ready
    await new_member(c, workspace_id)
    async with client(c, "member@example.com") as member:
        assert (await member.get(route)).json()["data"] == ready
        assert (await member.put(route, json=selected)).status_code == 403
    inherit = {**selected, "agentProviderId": None}
    assert (await c.put(route, json=inherit)).json()["data"] == {
        **inherit,
        "resolvedProviderId": default,
        "providerStatus": "READY",
    }
    cleared = {"defaultProviderId": None, "agentProviderId": None}
    assert (await c.put(route, json=cleared)).json()["data"] == empty


async def test_provider_settings_reject_foreign_and_disabled_ids_and_revalidate_selection(site):
    """An invalid Provider selection must not be written.

    When a bound provider is later disabled or deleted, immediately report unavailability and keep the
    selection for the administrator to repair.
    """

    c, _ = site
    workspace_id = await _scope(c)
    other_id = await workspace(c, "beta")
    route = _agent(workspace_id) + "/settings"
    initial = await c.get(route)
    assert initial.status_code == 200, initial.text
    foreign, _, _ = await _provider(c, other_id)
    disabled, _, _ = await _provider(c, workspace_id, enabled=False)
    default, _, _ = await _provider(c, workspace_id)
    enabled, providers, config = await _provider(c, workspace_id)
    selection = {"defaultProviderId": default, "agentProviderId": enabled}
    # An invalid attempt carries a valid default configuration, exposing whether the failure commits half
    # of it. When the full selection later becomes invalid it also must not fall back to that default.
    for invalid, status, code in (
        (foreign, 404, "AI_PROVIDER_NOT_FOUND"),
        (disabled, 409, "AI_PROVIDER_DISABLED"),
    ):
        result = await c.put(route, json={**selection, "agentProviderId": invalid})
        assert (result.status_code, result.json()["code"]) == (status, code)
        assert (await c.get(route)).json()["data"] == initial.json()["data"]
    assert (await c.put(route, json=selection)).status_code == 200
    provider_route = f"{providers}/{enabled}"
    status = {**selection, "resolvedProviderId": None, "providerStatus": "UNAVAILABLE"}
    assert (await c.put(provider_route, json={**config, "enabled": False})).status_code == 200
    assert (await c.get(route)).json()["data"] == {**status, "errorCode": "AI_PROVIDER_DISABLED"}
    assert (await c.delete(provider_route)).status_code == 200
    assert (await c.get(route)).json()["data"] == {**status, "errorCode": "AI_PROVIDER_NOT_FOUND"}


async def test_turn_history_is_bounded_scoped_and_excludes_private_columns(site):
    """Conversation history returns only public turn fields of the private session.

    Turns in the same microsecond sort stably by identifier, and raw thinking content is checked to remain
    unreadable.
    """
    c, db = site
    workspace_id = await _scope(c)
    conversation = await _create(c, workspace_id, "History")
    unrelated = await _create(c, workspace_id, "Unrelated")
    # Use a fixed time to construct ties while keeping real database queries, placing an unrelated turn
    # between two visible turns to check ownership and ordering.
    ids = sorted(str(uuid4()) for _ in range(3))
    created_at = datetime(2026, 11, 18, 1, 2, 3, 456789)
    alias = orm_alias(db.settings)

    def seed_turns():
        # The historical thinking body field is not mapped to the production Django row; the fixture writes
        # the physical column directly with bound parameters, then verifies the HTTP projection.
        with connections[alias].cursor() as cursor:
            cursor.executemany(
                "INSERT INTO veriq_agent_turns "
                "(business_id, session_id, request_id, attempt_id, has_attempt_id, "
                "created_at, text, status, reply, thinking) "
                "VALUES (%s,%s,%s,%s,1,%s,%s,'COMPLETED','Reply','Private reasoning from the old format')",
                [
                    (turn_id, owner["id"], str(uuid4()), str(uuid4()), created_at, text)
                    for turn_id, owner, text in zip(
                        ids,
                        (conversation, unrelated, conversation),
                        ("First", "Private", "Second"),
                        strict=True,
                    )
                ],
            )

    await run_orm_transaction(alias, seed_turns, lock_installation=True)
    sessions = _agent(workspace_id) + "/sessions"
    route = f"{sessions}/{conversation['id']}/turns"
    wrong_turn = await c.post(f"{route}/{ids[1]}/confirm")
    assert (wrong_turn.status_code, wrong_turn.json()["code"]) == (404, "AGENT_TURN_NOT_FOUND")
    archived = await c.delete(f"{sessions}/{conversation['id']}")
    assert archived.status_code == 200
    response = await c.get(route, params={"size": 1})
    assert response.status_code == 200, response.text
    first = response.json()["data"]
    assert first["items"] == [
        {
            "id": ids[0],
            "createdAt": "2026-11-18T01:02:03.456789Z",
            "text": "First",
            "status": "COMPLETED",
            "reply": "Reply",
        }
    ]
    assert first["total"] == 2 and first["totalPages"] == 2
    second = (await c.get(route, params={"page": 2, "size": 1})).json()["data"]
    assert [item["id"] for item in second["items"]] == [ids[2]]
    exact = await c.get(f"{route}/{ids[0]}")
    assert exact.status_code == 200, exact.text
    assert exact.json()["data"] == first["items"][0]
    denied = await c.get(f"{route}/{ids[1]}")
    assert denied.status_code == 404 and denied.json()["code"] == "AGENT_TURN_NOT_FOUND"
    matched = await c.get(route, params={"q": "SeCoNd", "size": 1})
    assert matched.status_code == 200, matched.text
    assert matched.json()["data"]["items"] == second["items"]
    assert matched.json()["data"]["total"] == 1
    assert (await c.get(route, params={"q": "%"})).json()["data"]["total"] == 0
    foreign = (
        await c.get(f"{sessions}/{unrelated['id']}/turns", params={"page": 2, "size": 1})
    ).json()["data"]
    assert foreign["items"] == [] and foreign["total"] == 1


async def test_turn_history_reconciles_expired_attempt_without_settling_active_stream(site):
    """Release the call attempt of an ordinary overdue turn when reading history discovers it.

    An already reserved streaming turn keeps waiting for real settlement under its own longer deadline.
    """
    c, db = site
    workspace_id = await _scope(c)
    provider_id, _, _ = await _provider(c, workspace_id)
    actor_id = (await c.get("/api/v1/account")).json()["data"]["id"]
    sessions = [
        _agent(workspace_id) + "/sessions/" + (await _create(c, workspace_id, title))["id"]
        for title in ("Plain", "Streaming", "Expired stream")
    ]
    turns = [str(uuid4()) for _ in sessions]
    attempts = [str(uuid4()) for _ in sessions]
    from srv.agent.models import AgentHistoryTurnRow
    from srv.ai.models import AiGenerationRow

    alias = orm_alias(db.settings)
    actor = "USER:" + actor_id

    def seed_reservations():
        for index, turn in enumerate(turns):
            started = now() - timedelta(minutes=7 if index == 2 else 2)
            AiGenerationRow.objects.using(alias).create(
                business_id=attempts[index],
                workspace_id=workspace_id,
                provider_id=provider_id,
                actor_id=actor_id,
                request_id=str(uuid4()),
                request_hash="0" * 64,
                created_at=started,
                month=started.strftime("%Y-%m"),
                status="RUNNING",
                purpose=AGENT_PURPOSE,
                reserved_micros=100,
                cost_micros=0,
                has_cost_micros=False,
                data={"outputTokenBound": 15} if index else {},
                created_by=actor,
                updated_by=actor,
            )
            with connections[alias].cursor() as cursor:
                cursor.execute(
                    "INSERT INTO veriq_agent_turns "
                    "(business_id, session_id, request_id, attempt_id, has_attempt_id, created_at, text, status) "
                    "VALUES (%s,%s,%s,%s,1,%s,'Review','RUNNING')",
                    [turn, sessions[index].split("/")[-1], str(uuid4()), attempts[index], started],
                )

    await run_orm_transaction(alias, seed_reservations, lock_installation=True)
    missing = await c.get(sessions[0] + "/turns/" + str(uuid4()))
    assert missing.status_code == 404
    status = await run_orm_transaction(
        alias,
        lambda: AgentHistoryTurnRow.objects.using(alias).get(business_id=turns[0]).status,
    )
    assert status == "RUNNING"
    first = await c.get(sessions[0] + "/turns/" + turns[0])
    assert first.status_code == 200, first.text
    assert first.json()["data"]["status"] == "FAILED"
    assert first.json()["data"]["errorCode"] == "AGENT_CALL_EXPIRED"
    active = await c.get(sessions[1] + "/turns")
    assert active.json()["data"]["items"][0]["status"] == "RUNNING"
    budgets = await run_orm_transaction(
        alias,
        lambda: {
            row.business_id: row
            for row in AiGenerationRow.objects.using(alias).filter(business_id__in=attempts[:2])
        },
    )
    assert budgets[attempts[0]].status == "FAILED" and budgets[attempts[0]].reserved_micros == 100
    assert budgets[attempts[1]].status == "RUNNING"
    final = await c.get(sessions[2] + "/turns")
    assert final.json()["data"]["items"][0]["status"] == "FAILED"
    budget = await run_orm_transaction(
        alias,
        lambda: AiGenerationRow.objects.using(alias).get(business_id=attempts[2]),
    )
    assert budget.status == "FAILED" and budget.reserved_micros == 100
