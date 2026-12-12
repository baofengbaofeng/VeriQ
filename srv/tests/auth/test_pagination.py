"""Prepare user and session records exceeding one page for public pagination endpoints, verifying page numbers.

Matched totals, account scope, and stable ordering for tied times.
"""

import asyncio
from datetime import timedelta
from threading import Event
from uuid import uuid4

import httpx

from srv.accounts.employee_orm import create_employee_session
from srv.accounts.models import EmployeePasswordRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.workspaces.models import InvitationRow
from srv.core.clock import now
from srv.core.token_digest import digest
from test_auth import setup, login


def _test_employee(admin, email, name, *, disabled=False, identifier=None):
    """Generate pagination-sample accounts that reuse the same hash.

    Preserve each real business identifier and administrator audit attribution.
    """
    actor = f"USER:{admin.business_id}"
    return EmployeePasswordRow(
        business_id=identifier or str(uuid4()),
        email=email,
        display_name=name,
        password_hash=admin.password_hash,
        disabled=disabled,
        system_admin=False,
        created_at=now(),
        created_by=actor,
        updated_by=actor,
    )


async def test_users_filtered_direct_pages_and_caps(site):
    """Filter by status and traverse the administrator user list page by page, comparing insertion order.

    Result identifiers, and verifying all pages share the same filter and permission scope.
    """
    c, db = site
    await setup(c)
    await login(c)
    alias = orm_alias(db.settings)

    def seed():
        users = EmployeePasswordRow.objects.using(alias)
        admin = users.get()
        rows = [
            _test_employee(
                admin,
                f"team-{index:03}@example.com",
                "Team User",
                disabled=index % 2 == 0,
            )
            for index in range(105)
        ]
        users.bulk_create(rows)
        return [row.business_id for row in reversed(rows) if row.disabled]

    expected = await run_orm_transaction(alias, seed)
    # Request the third page directly without reading the previous two; out-of-scope accounts and unmatched
    # filters must not enter the returned total or current records, preventing paginate-then-filter.
    params = {"q": "team-", "disabled": "true", "systemAdmin": "false", "size": "7"}
    for number in [3, 1, 8, 9]:
        response = await c.get("/api/v1/admin/users", params={**params, "page": number})
        assert response.status_code == 200
        data = response.json()["data"]
        ids = [item["id"] for item in data.pop("items")]
        assert ids == expected[(number - 1) * 7 : number * 7]
        assert data == {"page": number, "size": 7, "total": 53, "totalPages": 8}
    defaults = (await c.get("/api/v1/admin/users")).json()["data"]
    assert len(defaults.pop("items")) == 25
    assert defaults == {"page": 1, "size": 25, "total": 106, "totalPages": 5}
    for params in [
        {"size": "101"},
        {"size": "0"},
        {"size": "abc"},
        {"page": "0"},
        {"page": "1.2"},
        {"limit": "4"},
        {"cursor": "malformed"},
        {"disabled": "yes"},
        {"accountRole": "administrator,external"},
        {"permissions": "standard,"},
        {"q": "x" * 255},
    ]:
        assert (await c.get("/api/v1/admin/users", params=params)).status_code == 400
    empty = (await c.get("/api/v1/admin/users", params={"q": "team-%"})).json()["data"]
    assert empty == {"items": [], "page": 1, "size": 25, "total": 0, "totalPages": 0}
    admins = (
        await c.get("/api/v1/admin/users", params={"disabled": "false", "systemAdmin": "true"})
    ).json()["data"]["items"]
    assert len(admins) == 1 and admins[0]["email"] == "admin@example.com"
    standard = await c.get(
        "/api/v1/admin/users",
        params={
            "accountRole": "administrator,standard",
            "permissions": "standard",
            "disabled": "true",
            "page": 3,
            "size": 7,
        },
    )
    assert standard.status_code == 200, standard.text
    filtered = standard.json()["data"]
    assert filtered["total"] == 53 and [row["id"] for row in filtered["items"]] == expected[14:21]
    disjoint = await c.get(
        "/api/v1/admin/users", params={"accountRole": "standard", "permissions": "administrator"}
    )
    assert disjoint.status_code == 200 and disjoint.json()["data"]["total"] == 0
    # After logout, request the same valid page again; the administrator list must still reject unauthenticated
    # subjects and cannot restore old data because query conditions or cache match.
    await c.post("/api/v1/auth/logout", json={})
    assert (await c.get("/api/v1/admin/users", params={"page": 2})).status_code == 401


async def test_own_sessions_stable_ties_scope_and_caps(site):
    """Bulk-insert sessions with the same creation time for one user.

    Verify identifier order across pages and other accounts' independent visibility.
    """
    c, db = site
    await setup(c)
    await login(c)
    current = (await c.get("/api/v1/account/sessions")).json()["data"]["items"][0]["id"]
    created = now() - timedelta(minutes=1)
    alias = orm_alias(db.settings)

    def seed():
        users = EmployeePasswordRow.objects.using(alias)
        admin = users.get()
        other = _test_employee(admin, "other@example.com", "Other")
        other.save(using=alias, force_insert=True)
        expires = now() + timedelta(hours=1)

        def session(user, token, deadline):
            return create_employee_session(
                alias,
                employee_id=user.business_id,
                token_hash=digest(token),
                created=created,
                expires=deadline,
                editor=f"USER:{admin.business_id}",
                metadata={},
            ).business_id

        owned = [session(admin, f"owned-session-{index}", expires) for index in range(105)]
        session(admin, "expired-own-session", now() - timedelta(seconds=1))
        session(other, "foreign-session", expires)
        return owned

    own_ids = await run_orm_transaction(alias, seed)
    ids = []
    for number in range(1, 13):
        page = (await c.get("/api/v1/account/sessions", params={"size": 9, "page": number})).json()[
            "data"
        ]
        ids.extend(item["id"] for item in page["items"])
        assert page["total"] == 106 and page["totalPages"] == 12
    assert ids == [current, *reversed(own_ids)] and len(ids) == len(set(ids))
    for params in [{"size": "101"}, {"page": "0"}, {"cursor": "invalid"}]:
        assert (await c.get("/api/v1/account/sessions", params=params)).status_code == 400
    async with httpx.AsyncClient(
        base_url=str(c.base_url), headers={"Origin": str(c.base_url).rstrip("/")}
    ) as other_client:
        state = await other_client.get("/api/v1/setup")
        other_client.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
        await login(other_client, "other@example.com")
        other = (await other_client.get("/api/v1/account/sessions", params={"page": 2})).json()[
            "data"
        ]
        assert other["items"] == [] and other["total"] == 2
        assert (
            await other_client.get("/api/v1/admin/users", params={"page": 2})
        ).status_code == 403


async def test_persisted_search_runs_on_all_authorized_collection_routes(site):
    """Submit searches and out-of-range pages to real routes, covering joined queries, empty pages.

    The notification's independent watermark; artifact routes are covered by online and offline report tests.
    """
    from test_workspace import workspace

    client, _ = site
    await setup(client)
    await login(client)
    space = await workspace(client)
    base = f"/api/v1/workspaces/{space}"
    content = {
        "kind": "ELEMENT_CATALOG",
        "document": {
            "schemaVersion": "1.0",
            "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
        },
    }
    response = await client.post(
        base + "/resources",
        json={
            "kind": "ELEMENT_CATALOG",
            "key": "catalog",
            "name": "Catalog",
            "content": content,
        },
    )
    assert response.status_code == 201, response.text
    resource = base + "/resources/" + response.json()["data"]["id"]
    created = await client.post(base + "/agent/sessions", json={"title": "Day shift"})
    conversation = created.json()["data"]["id"]
    account = (await client.post(base + "/service-accounts", json={"name": "shift"})).json()[
        "data"
    ]["id"]
    paths = [
        "/api/v1/workspaces",
        "/api/v1/admin/users",
        "/api/v1/account/sessions",
        "/api/v1/notifications",
        *(
            base + "/" + suffix
            for suffix in (
                "members",
                "invitations",
                "resources",
                "resources/dataset-copies",
                "agent/sessions",
                f"agent/sessions/{conversation}/turns",
                f"agent/sessions/{conversation}/tasks",
                "execution-plans",
                "ai/providers",
                "ai/generations",
                "service-accounts",
                f"service-accounts/{account}/tokens",
                "runs",
                "runtimes",
                "bundles",
                "audit",
                "credentials",
                "auth-adapters",
            )
        ),
        resource + "/versions",
        resource + "/dependents",
    ]
    for path in paths:
        params = {"page": 3, "size": 1, "q": "%_not_a_match"}
        if path.endswith("/dataset-copies"):
            params["sourceWorkspaceId"] = space
        response = await client.get(path, params=params)
        assert response.status_code == 200, (path, response.text)
        page = response.json()["data"]
        assert {k: page[k] for k in ("items", "page", "size", "total", "totalPages")} == {
            "items": [],
            "page": 3,
            "size": 1,
            "total": 0,
            "totalPages": 0,
        }, path
    directory = await client.get(
        "/api/v1/admin/users",
        params={
            "workspaceId": space,
            "sort": "membership:asc,role:desc",
        },
    )
    assert directory.status_code == 200 and directory.json()["data"]["items"]
    for path, sort in [
        ("/api/v1/account/sessions", "expiresAt:asc,lastActiveAt:desc"),
        (base + "/members", "role:asc,status:desc"),
        (base + "/resources", "version:desc,updatedAt:asc,status:desc"),
        (base + "/service-accounts", "disabled:asc,createdAt:desc"),
    ]:
        result = await client.get(path, params={"size": 1, "sort": sort})
        assert result.status_code == 200 and result.json()["data"]["items"], (path, result.text)
        assert (await client.get(path, params={"sort": "email:asc"})).status_code == 400
    for path, query in [
        ("/api/v1/account/sessions", "当前会话"),
        (base + "/members", "所有者"),
        (base + "/agent/sessions", "shift"),
        (base + "/resources", "CATALOG"),
    ]:
        result = (await client.get(path, params={"size": 1, "q": query})).json()["data"]
        assert result["total"] == len(result["items"]) == 1, path


async def test_page_transaction_reads_membership_count_and_rows_in_one_snapshot(site, monkeypatch):
    """After the real list request counts, pause page reading while another connection commits an employee.

    Then compare this snapshot's and the next request's visible scope.
    """
    from django.db.models import QuerySet
    from srv.accounts.models import EmployeeRow

    client, database = site
    await setup(client)
    await login(client)
    counted, committed = Event(), Event()
    original_count = QuerySet.count

    def wait_for_new_employee(query):
        """Keep the production count query and place the pause after it returns.

        Release the same request's page read only after the independent write transaction commits.
        """
        total = original_count(query)
        if query.model is EmployeeRow and not counted.is_set():
            counted.set()
            assert committed.wait(30)
        return total

    monkeypatch.setattr(QuerySet, "count", wait_for_new_employee)
    path = "/api/v1/admin/users"
    request = asyncio.create_task(client.get(path))
    new_id = str(uuid4())
    try:
        assert await asyncio.to_thread(counted.wait, 30)
        alias = orm_alias(database.settings)
        owner = await EmployeePasswordRow.objects.using(alias).aget()
        later = _test_employee(owner, "later@example.com", "Later", identifier=new_id)
        await later.asave(using=alias, force_insert=True)
    finally:
        committed.set()
        response = await request
    assert response.status_code == 200
    page = response.json()["data"]
    assert page["total"] == 1 and [row["id"] for row in page["items"]] == [owner.business_id]
    next_response = await client.get(path)
    assert next_response.status_code == 200
    page = next_response.json()["data"]
    assert page["total"] == 2 and {row["id"] for row in page["items"]} == {
        owner.business_id,
        new_id,
    }


async def test_search_session_device_as_displayed(site):
    """The browser and operating system of the same account form a copyable device name.

    A missing side keeps a placeholder, and both localized OTHER names also match as a whole.
    """
    client, db = site
    await setup(client)
    # The current test client also has a valid session; fix its device type to Firefox / Linux, which does not
    # participate in the four target projections below.
    client.headers["User-Agent"] = "Mozilla/5.0 (X11; Linux x86_64) Firefox/123.0"
    await login(client)
    pairs = [
        ("CHROME", "WINDOWS"),
        (None, "WINDOWS"),
        ("OTHER", "OTHER"),
        ("EDGE", None),
    ]
    alias = orm_alias(db.settings)

    def seed():
        owner = EmployeePasswordRow.objects.using(alias).get()
        ids = []
        for browser, system in pairs:
            metadata = {}
            if browser is not None:
                metadata["browser"] = browser
            if system is not None:
                metadata["operating_system"] = system
            row = create_employee_session(
                alias,
                employee_id=owner.business_id,
                token_hash=digest(str(uuid4())),
                created=now(),
                expires=now() + timedelta(hours=1),
                editor=f"USER:{owner.business_id}",
                metadata=metadata,
            )
            ids.append(row.business_id)
        return ids

    ids = await run_orm_transaction(alias, seed)
    for term, expected in [
        ("Chrome / Windows", ids[:1]),
        ("/ Windows", ids[:2]),
        ("— / Windows", ids[1:2]),
        ("Other browser / Other operating system", ids[2:3]),
        ("其他浏览器 / 其他操作系统", ids[2:3]),
        ("Microsoft Edge / —", ids[3:]),
    ]:
        page = (await client.get("/api/v1/account/sessions", params={"q": term})).json()["data"]
        assert {item["id"] for item in page["items"]} == set(expected) and page["total"] == len(
            expected
        ), term


async def test_single_identifier_filters_reject_ambiguous_inputs(site):
    """Optional-identifier omission and an explicit empty value must be distinguished; duplicate identifiers.

    Whitespace-padded UUIDs cannot be selected or trimmed and accepted by the transport framework.
    """
    from test_workspace import workspace

    client, _ = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    prefix = f"/api/v1/workspaces/{ws}"
    for path, name in [
        ("/api/v1/workspaces", "excludeId"),
        (prefix + "/credentials", "identityId"),
        (prefix + "/resources/dataset-copies", "sourceWorkspaceId"),
        ("/api/v1/admin/users", "workspaceId"),
    ]:
        for values in [[""], [ws, ws]] + ([[f" {ws}"]] if name != "identityId" else []):
            response = await client.get(path, params=[(name, value) for value in values])
            assert response.status_code == 400 and response.json()["code"] == "INVALID_FILTER", (
                name,
                values,
                response.text,
            )
        response = await client.get(path)
        assert response.status_code == (400 if name == "sourceWorkspaceId" else 200), path


async def test_invitation_filter_and_dto_share_request_time(site, monkeypatch):
    """Simulate an invitation expiring exactly between query and serialization.

    The filter and DTO must follow the time obtained by the same request.
    """
    from test_workspace import invite, workspace
    from srv.workspaces import workspace_drf

    client, db = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    await invite(client, ws, "boundary@example.com")
    cutoff = now() - timedelta(seconds=1)
    changed = (
        await InvitationRow.objects.using(orm_alias(db.settings))
        .filter(workspace_id=ws, email="boundary@example.com")
        .aupdate(expires_at=cutoff)
    )
    assert changed == 1
    observations = iter((cutoff - timedelta(microseconds=1), cutoff))
    monkeypatch.setattr(workspace_drf, "now", lambda: next(observations))
    response = await client.get(
        f"/api/v1/workspaces/{ws}/invitations", params={"status": "PENDING"}
    )
    page = response.json()["data"]
    assert page["total"] == 1 and [row["status"] for row in page["items"]] == ["PENDING"]
