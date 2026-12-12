"""Verify in-app notification transport with real sessions and two independent Django ASGI applications.

Requests check CSRF along the same deployment domain.
"""

import asyncio
import json
from contextlib import asynccontextmanager, contextmanager
from uuid import uuid4

from database_safety import assert_isolated_database, reset_isolated_tables

import httpx
import pytest
from asgiref.sync import async_to_sync
from django.db.backends.utils import CursorWrapper

from control_fixture import bind_loopback_sockets, hold_installation_lock, listen_control
from test_inbox import _bring_deliveries_due, _make_replies
from srv.accounts.models import SessionRow
from srv.core.logging_context import current_trace
from srv.operations.models import AuditRow
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.persistence.migrate import migrate
from srv.config.installation import provision_setup_secret
from srv.core.token_digest import digest
from srv.config.settings import Settings
from srv.core.validation import validate_api

_ORIGIN = "http://veriq.test"
_PASSWORD = "Long password 123!"
_ROOT = "/api/v1/notifications"


@asynccontextmanager
async def _node(settings):
    """Each node uses a separate connection pool and application state and obtains a system-assigned loopback port.

    Avoiding contention with local development services or other test processes.
    """
    database = Database(settings)
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    try:
        async with listen_control(settings, database, sockets):
            yield f"http://127.0.0.1:{sockets[0].getsockname()[1]}", database
    finally:
        await database.close()


@pytest.fixture(name="notification_nodes")
async def _notification_nodes(tmp_path, site_environment):
    """The dedicated test database must satisfy both database-name and table-name constraints before rebuilding.

    Then migrate to the current version and initialize one control-plane installation record.
    """
    dsn = site_environment["mysql_dsn"]
    assert_isolated_database(dsn)
    settings = Settings(
        database_url=dsn,
        public_url=_ORIGIN,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        artifact_directory=str(tmp_path / "artifacts"),
    )
    database = Database(settings)
    try:
        await reset_isolated_tables(database)
        await migrate(settings)
        await provision_setup_secret(database.settings, "operator-secret")
    finally:
        await database.close()
    async with _node(settings) as first, _node(settings) as second:
        yield first, second


@asynccontextmanager
async def _client(address, email=None):
    """Make a real anonymous setup request to obtain the anti-CSRF token.

    When the test requires login, use the server-updated token and session cookie.
    """
    async with httpx.AsyncClient(
        base_url=address, headers={"Origin": _ORIGIN}, timeout=10, trust_env=False
    ) as client:
        boot = await client.get("/api/v1/setup")
        client.headers["X-CSRF-Token"] = boot.json()["data"]["csrfToken"]
        if email is not None:
            login = await client.post(
                "/api/v1/auth/login", json={"email": email, "password": _PASSWORD}
            )
            assert login.status_code == 200, login.text
            client.headers["X-CSRF-Token"] = login.json()["data"]["csrfToken"]
        yield client


async def _install(address):
    """The two-node installation shares one database.

    First complete setup on the writer node, then create a registered invitation recipient without
    workspace membership.
    """
    async with _client(address) as client:
        setup = await client.post(
            "/api/v1/setup",
            json={
                "installationSecret": "operator-secret",
                "email": "admin@example.com",
                "displayName": "Administrator",
                "password": _PASSWORD,
            },
        )
        assert setup.status_code == 201, setup.text
    async with _client(address, "admin@example.com") as owner:
        created = await owner.post(
            "/api/v1/admin/users",
            json={
                "email": "recipient@example.com",
                "displayName": "Recipient",
                "password": _PASSWORD,
                "systemAdmin": False,
            },
        )
        assert created.status_code == 201, created.text


async def _invite(owner, key):
    """Send notifications through the real invitation write entry point.

    Using an independent workspace each time to get a different delivery; the test does not forge messages through
    internal interfaces.
    """
    workspace = await owner.post("/api/v1/workspaces", json={"key": key, "name": key})
    assert workspace.status_code == 201, workspace.text
    workspace_id = workspace.json()["data"]["id"]
    invitation = await owner.post(
        f"/api/v1/workspaces/{workspace_id}/invitations",
        json={"email": "recipient@example.com", "role": "VIEWER"},
    )
    assert invitation.status_code == 201, invitation.text
    return workspace_id, invitation.json()["data"]["id"]


async def _frame(lines):
    """Read the actual network stream frame by frame and skip heartbeats.

    Progression waits on concrete events, so early server closure or a missing event results in failure.
    """
    async with asyncio.timeout(10):
        current = {}
        async for line in lines:
            if line.startswith("event: "):
                current["event"] = line[7:]
            elif line.startswith("data: "):
                current["data"] = json.loads(line[6:])
            elif not line and current:
                return current
    raise AssertionError("Stream ended before a complete event")


async def test_inbox_requires_session_csrf_and_same_origin(notification_nodes):
    """Verify that anonymous and forged-origin requests terminate at the transport layer.

    Error responses still use the unified JSON envelope without establishing a persistent event stream.
    """
    (first, _), (second, _) = notification_nodes
    await _install(first)
    async with _client(second) as anonymous:
        assert (await anonymous.get(_ROOT)).status_code == 401
        assert (await anonymous.post(_ROOT + "/stream", json={})).status_code == 401
    async with _client(second, "recipient@example.com") as recipient:
        rejected = await recipient.post(
            _ROOT + "/stream", json={}, headers={"Origin": "http://other.test"}
        )
        assert rejected.status_code == 403 and rejected.json()["code"] == "ORIGIN_FORBIDDEN"
        recipient.headers.pop("X-CSRF-Token")
        rejected = await recipient.post(_ROOT + "/stream", json={})
        assert rejected.status_code == 403 and rejected.json()["code"] == "CSRF_FORBIDDEN"
        invalid = await recipient.get(_ROOT, params={"unread": "yes"})
        assert invalid.status_code == 400 and invalid.json()["code"] == "INVALID_FILTER"


async def _receive_invitation(owner, recipient):
    """Node B keeps a real stream connection while node A submits the first invitation.

    Also verify the empty-inbox first frame, proxy headers, and a valid cross-node version frame.
    """
    async with recipient.stream("POST", _ROOT + "/stream", json={}) as response:
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        assert response.headers["x-accel-buffering"] == "no"
        lines = response.aiter_lines()
        assert await _frame(lines) == {"event": "inbox", "data": {"revision": "0"}}
        workspace_id, invitation_id = await _invite(owner, "first")
        inbox_event = await _frame(lines)
        validate_api("NotificationInboxEvent", inbox_event["data"])
        assert inbox_event["event"] == "inbox"
        revision = int(inbox_event["data"]["revision"])
        assert revision > 0
        return workspace_id, invitation_id, revision


async def _mark_and_reconnect(address, recipient, through, revision):
    """On the original writer node, reuse the existing browser session and mark the old snapshot.

    When recreating the connection, continue only from the persisted version read by that node.
    """
    async with httpx.AsyncClient(
        base_url=address, cookies=recipient.cookies, headers=recipient.headers, trust_env=False
    ) as other:
        read_all = await other.post(_ROOT + "/read-all", json={"through": through})
        assert read_all.status_code == 200 and read_all.json()["data"] == {"updated": 1}
        async with other.stream("POST", _ROOT + "/stream", json={}) as response:
            assert response.status_code == 200
            latest = await _frame(response.aiter_lines())
            assert latest["event"] == "inbox"
            assert int(latest["data"]["revision"]) > revision


async def test_cross_node_stream_reconnect_and_read_watermark(notification_nodes):
    """Write on node A and push from node B, reading state only through real HTTP.

    Verify that the read watermark does not consume the second invitation submitted after it.
    """
    (first, _), (second, _) = notification_nodes
    await _install(first)
    async with (
        _client(first, "admin@example.com") as owner,
        _client(second, "recipient@example.com") as recipient,
    ):
        workspace_id, invitation_id, revision = await _receive_invitation(owner, recipient)
        inbox = (await recipient.get(_ROOT)).json()["data"]
        validate_api("NotificationInboxDTO", inbox)
        assert inbox["unreadCount"] == 1
        notification = inbox["items"][0]
        assert notification["workspaceId"] == workspace_id
        assert notification["invitationId"] == invitation_id
        assert notification["invitationStatus"] == "PENDING"
        public_path = _ROOT + "/" + notification["id"]
        assert (await owner.get(public_path)).status_code == 404
        await _invite(owner, "second")
        await _mark_and_reconnect(first, recipient, inbox["readThrough"], revision)
        unread = (await recipient.get(_ROOT, params={"unread": "true"})).json()["data"]
        assert unread["unreadCount"] == 1 and len(unread["items"]) == 1
        assert unread["items"][0]["workspaceId"] != workspace_id
        cleared = await recipient.get(public_path)
        assert cleared.json()["data"]["readAt"]
        accepted = await recipient.post(public_path + "/accept", json={})
        assert accepted.status_code == 200 and accepted.json()["data"] == {
            "workspaceId": workspace_id
        }


async def test_native_inbox_scope_updates_and_watermark(notification_nodes):
    """Verify that the two nodes share delivery watermarks, permission constraints, and quick-accept results."""
    pytest.importorskip("MySQLdb")

    (first, _), (second, _) = notification_nodes
    await _install(first)
    async with (
        _client(first, "admin@example.com") as owner,
        _client(second, "recipient@example.com") as recipient,
    ):
        scope, invitation_id = await _invite(owner, "native-inbox-first")
        listing = await recipient.get(_ROOT, params={"q": "NATIVE-INBOX", "size": 1})
        assert listing.is_success, listing.text
        inbox = listing.json()["data"]
        validate_api("NotificationInboxDTO", inbox)
        assert (inbox["total"], inbox["unreadCount"]) == (1, 1)
        assert inbox["items"][0]["invitationId"] == invitation_id
        path = f"{_ROOT}/{inbox['items'][0]['id']}"
        assert (await owner.get(path)).status_code == 404
        assert (await recipient.get(path)).json()["data"]["readAt"] is None

        later, _ = await _invite(owner, "native-inbox-second")
        read_all = await recipient.post(f"{_ROOT}/read-all", json={"through": inbox["readThrough"]})
        assert read_all.is_success, read_all.text
        assert read_all.json()["data"] == {"updated": 1}
        older = (await recipient.get(_ROOT, params={"page": 2, "size": 1})).json()["data"]
        assert older["total"] == 2
        assert older["items"][0]["workspaceId"] == scope and older["items"][0]["readAt"]
        newest = (await recipient.get(_ROOT, params={"unread": "true"})).json()["data"]
        assert newest["total"] == 1 and newest["items"][0]["workspaceId"] == later
        matching = await recipient.get(
            _ROOT,
            params={"kinds": "AGENT_REPLY,WORKSPACE_INVITED", "unread": "true", "size": 1},
        )
        assert matching.is_success, matching.text
        assert matching.json()["data"]["items"] == newest["items"]
        excluded = (
            await recipient.get(_ROOT, params={"kinds": "AGENT_REPLY,RUN_FINISHED"})
        ).json()["data"]
        assert (excluded["items"], excluded["total"], excluded["unreadCount"]) == ([], 0, 1)
        for invalid in ("kinds=", "kinds=UNKNOWN", "kinds=AGENT_REPLY&kinds=RUN_STARTED"):
            rejected = await recipient.get(f"{_ROOT}?{invalid}")
            assert rejected.status_code == 400 and rejected.json()["code"] == "INVALID_FILTER"
        assert (await recipient.get(_ROOT)).json()["data"]["unreadCount"] == 1
        newer_path = f"{_ROOT}/{newest['items'][0]['id']}"
        wrong = await owner.post(f"{_ROOT}/read-all", json={"through": inbox["readThrough"]})
        assert wrong.status_code == 400 and wrong.json()["code"] == "INVALID_READ_THROUGH"
        mark = await recipient.post(newer_path + "/read", json={})
        assert mark.is_success and mark.json()["data"]["readAt"]
        accepted = await recipient.post(path + "/accept", json={})
        assert accepted.is_success and accepted.json()["data"] == {"workspaceId": scope}
        repeat = await recipient.post(path + "/accept", json={})
        assert repeat.is_success and repeat.json()["data"] == accepted.json()["data"]
        assert (await recipient.get(f"/api/v1/workspaces/{scope}")).is_success
        unseen = await recipient.post(
            f"{_ROOT}/agent-seen",
            json={"workspaceId": scope, "sessionId": invitation_id, "turnId": invitation_id},
        )
        assert unseen.is_success and unseen.json()["data"] == {"acknowledged": False}


async def test_native_list_delivers_due_agent_only_after_authorization(notification_nodes):
    """Queries by the same account directly advance due Agent replies.

    When delivery is unconfirmed or authorization is lost, visible unread counts do not increase.
    """
    pytest.importorskip("MySQLdb")
    (first, writer), (second, _) = notification_nodes
    await _install(first)
    async with (
        _client(first, "admin@example.com") as owner,
        _client(second, "recipient@example.com") as recipient,
    ):
        scope, _ = await _invite(owner, "native-agent-inbox")
        owner_id = (await owner.get("/api/v1/account")).json()["data"]["id"]
        early, late = str(uuid4()), str(uuid4())
        conversation = await _make_replies(writer, scope, owner_id, early, late)

        async def seen(account, turn):
            return await account.post(
                f"{_ROOT}/agent-seen",
                json={"workspaceId": scope, "sessionId": conversation, "turnId": turn},
            )

        for account, eligible in ((recipient, False), (owner, True)):
            response = await seen(account, early)
            assert response.is_success and response.json()["data"] == {"acknowledged": eligible}
        await _bring_deliveries_due(writer, owner_id)
        listed = await owner.get(_ROOT, params={"q": "PRIVATE CONVERSATION"})
        assert listed.is_success, listed.text
        items = listed.json()["data"]
        assert (items["total"], items["unreadCount"]) == (1, 1)
        assert [(item["turnId"], item["preview"]) for item in items["items"]] == [
            (late, "答" * 120)
        ]
        assert (await seen(owner, late)).json()["data"] == {"acknowledged": True}
        assert (await owner.get(_ROOT)).json()["data"]["unreadCount"] == 0

        async with owner.stream("POST", _ROOT + "/stream", json={}) as stream:
            assert stream.is_success
            lines = stream.aiter_lines()
            previous = int((await _frame(lines))["data"]["revision"])
            prompted = str(uuid4())
            await _make_replies(writer, scope, owner_id, prompted)
            await _bring_deliveries_due(writer, owner_id)
            revision = await _frame(lines)
            assert revision["event"] == "inbox" and int(revision["data"]["revision"]) > previous
        later_delivered = (await owner.get(_ROOT, params={"unread": "true"})).json()["data"]
        assert [item["turnId"] for item in later_delivered["items"]] == [prompted]


async def test_native_notification_stream_closes_after_peer_logout(notification_nodes):
    """Verify that the notification stream delivers its first frame.

    It terminates after another node revokes the session.
    """
    pytest.importorskip("MySQLdb")

    (first, _), (second, reader) = notification_nodes
    await _install(first)
    async with _client(second, "recipient@example.com") as recipient:
        async with recipient.stream("POST", _ROOT + "/stream", json={}) as response:
            assert response.status_code == 200
            correlation = response.headers["X-Request-Id"]
            lines = response.aiter_lines()
            assert await _frame(lines) == {"event": "inbox", "data": {"revision": "0"}}
            async with httpx.AsyncClient(
                base_url=first,
                cookies=recipient.cookies,
                headers=recipient.headers,
                trust_env=False,
            ) as other:
                assert (await other.post("/api/v1/auth/logout", json={})).is_success
            assert await _frame(lines) == {
                "event": "authorization",
                "data": {"code": "AUTHENTICATION_REQUIRED"},
            }
            async with asyncio.timeout(5):
                assert [line async for line in lines] == []
    assert (
        await _stream_audit(reader, correlation)
    ).action == "http.cookie.401.post.notification-stream"

    async with _client(second, "recipient@example.com") as recipient:
        async with recipient.stream("POST", _ROOT + "/stream", json={}) as response:
            assert response.status_code == 200
            correlation = response.headers["X-Request-Id"]
            assert (await _frame(response.aiter_lines()))["event"] == "inbox"
    assert (
        await _stream_audit(reader, correlation)
    ).action == "http.cookie.499.post.notification-stream"


async def _stream_audit(reader, correlation):
    rows = AuditRow.objects.using(orm_alias(reader.settings)).filter(business_id=correlation)
    async with asyncio.timeout(5):
        while True:
            outcome = await rows.afirst()
            if outcome is not None:
                return outcome
            await asyncio.sleep(0.01)


async def test_stream_session_revocation_visible_across_nodes(notification_nodes):
    """An established stream connection is still checked against the active session.

    After another node logs out, it receives only a stable authorization event, then the connection
    ends and notifications cannot be read.
    """
    (first, _), (second, _) = notification_nodes
    await _install(first)
    async with _client(second, "recipient@example.com") as recipient:
        async with recipient.stream("POST", _ROOT + "/stream", json={}) as response:
            assert response.status_code == 200
            lines = response.aiter_lines()
            assert (await _frame(lines))["event"] == "inbox"
            async with httpx.AsyncClient(
                base_url=first,
                cookies=recipient.cookies,
                headers=recipient.headers,
                trust_env=False,
            ) as other:
                assert (await other.post("/api/v1/auth/logout", json={})).status_code == 200
            assert await _frame(lines) == {
                "event": "authorization",
                "data": {"code": "AUTHENTICATION_REQUIRED"},
            }
            async with asyncio.timeout(5):
                assert [line async for line in lines] == []
        assert (await recipient.get(_ROOT)).status_code == 401


@contextmanager
def _observe_installation_lock(monkeypatch):
    """Capture real row-lock calls by the trace ID of a single HTTP request.

    Observe only when that request reaches the driver.
    """
    attempting = asyncio.Event()
    trace = uuid4().hex
    loop = asyncio.get_running_loop()
    execute = CursorWrapper.execute

    def observe(cursor, sql, params=None):
        """Record that the current request has started waiting for the installation lock.

        Retain the parameters and driver call that Django actually issued.
        """
        context = current_trace()
        if (
            context is not None
            and context.trace_id == trace
            and "veriq_installation" in sql
            and "FOR UPDATE" in sql
        ):
            loop.call_soon_threadsafe(attempting.set)
        return execute(cursor, sql, params)

    with monkeypatch.context() as scope:
        scope.setattr(CursorWrapper, "execute", observe)
        yield attempting, {"X-Trace-Id": trace}


async def _queue_under_held_lock(tasks, operation, attempting):
    """The lock-holding transaction waits only for the target request to submit its lock-acquisition statement to the.

    Driver; a request returning earlier did not join the same database serialization boundary.
    """
    request = tasks.create_task(operation)
    observed = tasks.create_task(attempting.wait())
    async with asyncio.timeout(5):
        done, _ = await asyncio.wait({request, observed}, return_when=asyncio.FIRST_COMPLETED)
    assert request not in done, "HTTP request returned before the installation lock was released"
    return request


async def _read_after_revoke(writer, recipient, route, monkeypatch):
    """Hold the lock to simulate another node committing a session revocation.

    The target request must reauthorize after acquiring the same installation lock.
    """
    session_token = recipient.cookies.get("veriq_session")
    assert session_token
    alias = orm_alias(writer.settings)
    async with asyncio.TaskGroup() as tasks:
        with _observe_installation_lock(monkeypatch) as (attempting, headers):

            async def read_in_parallel():
                return await _queue_under_held_lock(
                    tasks, recipient.get(route, headers=headers), attempting
                )

            def revoke():
                request = async_to_sync(read_in_parallel)()
                removed, _ = (
                    SessionRow.objects.using(alias)
                    .filter(token_hash=digest(session_token))
                    .delete()
                )
                assert removed == 1
                return request

            request = await run_orm_transaction(alias, revoke, lock_installation=True)
            return await request


@pytest.mark.parametrize("detail", [False, True], ids=["list", "detail"])
async def test_inbox_read_waits_for_inflight_session_revocation(
    notification_nodes, detail, monkeypatch
):
    """Once a concurrent logout commits in a real MySQL transaction.

    A queued list or detail request must re-confirm the session and end with an authentication error.
    """
    (first, writer), (second, _) = notification_nodes
    await _install(first)
    async with (
        _client(first, "admin@example.com") as owner,
        _client(second, "recipient@example.com") as recipient,
    ):
        await _invite(owner, "revoked-reader")
        initial = await recipient.get(_ROOT)
        assert initial.status_code == 200
        notification = initial.json()["data"]["items"][0]
        route = f"{_ROOT}/{notification['id']}" if detail else _ROOT
        response = await _read_after_revoke(writer, recipient, route, monkeypatch)
        assert response.status_code == 401
        assert response.json()["code"] == "AUTHENTICATION_REQUIRED"
        assert "data" not in response.json()


async def test_http_logout_waits_for_installation_lock(notification_nodes, monkeypatch):
    """When another node holds the lock, the actual logout request must also queue.

    After successful logout the old client cannot open the inbox, and a second logout still returns
    the existing error.
    """
    (first, _), (second, reader) = notification_nodes
    await _install(first)
    async with _client(second, "recipient@example.com") as recipient:
        assert (await recipient.get(_ROOT)).status_code == 200
        async with httpx.AsyncClient(
            base_url=first, cookies=recipient.cookies, headers=recipient.headers, trust_env=False
        ) as logout_client:
            async with asyncio.TaskGroup() as tasks:
                async with hold_installation_lock(reader):
                    with _observe_installation_lock(monkeypatch) as (attempting, headers):
                        request = await _queue_under_held_lock(
                            tasks,
                            logout_client.post("/api/v1/auth/logout", json={}, headers=headers),
                            attempting,
                        )
                completed = await request
            assert completed.status_code == 200 and completed.json()["data"] == {}
            repeated = await logout_client.post("/api/v1/auth/logout", json={})
            assert (
                repeated.status_code == 401 and repeated.json()["code"] == "AUTHENTICATION_REQUIRED"
            )
        old_session = await recipient.get(_ROOT)
        assert (
            old_session.status_code == 401
            and old_session.json()["code"] == "AUTHENTICATION_REQUIRED"
        )
