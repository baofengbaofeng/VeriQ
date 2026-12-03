"""为公开分页接口准备超过单页上限的用户和会话记录，核对页码、匹配总数、账号范围及时间并列时的稳定排序。"""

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
    """复用同一散列为分页样本生成账号，保留各自真实业务编号和管理员审计归属。"""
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
    """按状态筛选后逐页遍历管理员用户列表，比对插入顺序与结果标识，并验证所有页共享相同的筛选与权限范围。"""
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
        return [row.business_id for row in rows if row.disabled]

    expected = await run_orm_transaction(alias, seed)
    # 直接请求第三页且不读取此前两页，范围外账号和未命中的筛选项不得出现在返回总数或当前记录中，防止先分页再过滤。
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
        {"q": "x" * 255},
    ]:
        assert (await c.get("/api/v1/admin/users", params=params)).status_code == 400
    empty = (await c.get("/api/v1/admin/users", params={"q": "team-%"})).json()["data"]
    assert empty == {"items": [], "page": 1, "size": 25, "total": 0, "totalPages": 0}
    admins = (
        await c.get(
            "/api/v1/admin/users", params={"disabled": "false", "systemAdmin": "true"}
        )
    ).json()["data"]["items"]
    assert len(admins) == 1 and admins[0]["email"] == "admin@example.com"
    # 退出登录后再次请求相同有效页码，管理员列表仍必须拒绝未认证主体，不能因为查询条件或缓存相同而恢复旧数据。
    await c.post("/api/v1/auth/logout", json={})
    assert (await c.get("/api/v1/admin/users", params={"page": 2})).status_code == 401


async def test_own_sessions_stable_ties_scope_and_caps(site):
    """为同一用户批量插入创建时间相同的会话，核对跨页时的标识次序和其他账号的独立可见范围。"""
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

        owned = [
            session(admin, f"owned-session-{index}", expires) for index in range(105)
        ]
        session(admin, "expired-own-session", now() - timedelta(seconds=1))
        session(other, "foreign-session", expires)
        return owned

    own_ids = await run_orm_transaction(alias, seed)
    ids = []
    for number in range(1, 13):
        page = (
            await c.get("/api/v1/account/sessions", params={"size": 9, "page": number})
        ).json()["data"]
        ids.extend(item["id"] for item in page["items"])
        assert page["total"] == 106 and page["totalPages"] == 12
    assert ids == sorted(own_ids) + [current] and len(ids) == len(set(ids))
    for params in [{"size": "101"}, {"page": "0"}, {"cursor": "invalid"}]:
        assert (
            await c.get("/api/v1/account/sessions", params=params)
        ).status_code == 400
    async with httpx.AsyncClient(
        base_url=str(c.base_url), headers={"Origin": str(c.base_url).rstrip("/")}
    ) as other_client:
        state = await other_client.get("/api/v1/setup")
        other_client.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
        await login(other_client, "other@example.com")
        other = (
            await other_client.get("/api/v1/account/sessions", params={"page": 2})
        ).json()["data"]
        assert other["items"] == [] and other["total"] == 2
        assert (
            await other_client.get("/api/v1/admin/users", params={"page": 2})
        ).status_code == 403


async def test_persisted_search_runs_on_all_authorized_collection_routes(site):
    """向真实路由提交搜索和越界页，覆盖联合查询、空页及通知独立水位，制品路由由在线和离线报告测试覆盖。"""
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
            "elements": [
                {"key": "save", "locator": {"by": "veriqId", "value": "save"}}
            ],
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
    account = (
        await client.post(base + "/service-accounts", json={"name": "shift"})
    ).json()["data"]["id"]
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
        assert {
            k: page[k] for k in ("items", "page", "size", "total", "totalPages")
        } == {
            "items": [],
            "page": 3,
            "size": 1,
            "total": 0,
            "totalPages": 0,
        }, path
    for path, query in [
        ("/api/v1/account/sessions", "当前会话"),
        (base + "/members", "所有者"),
        (base + "/agent/sessions", "shift"),
        (base + "/resources", "CATALOG"),
    ]:
        result = (await client.get(path, params={"size": 1, "q": query})).json()["data"]
        assert result["total"] == len(result["items"]) == 1, path


async def test_page_transaction_reads_membership_count_and_rows_in_one_snapshot(
    site, monkeypatch
):
    """管理员在真实列表请求计数后暂停读页，待另一个连接提交员工，再比较本次快照和下一次请求的可见范围。"""
    from django.db.models import QuerySet
    from srv.accounts.models import EmployeeRow

    client, database = site
    await setup(client)
    await login(client)
    counted, committed = Event(), Event()
    original_count = QuerySet.count

    def wait_for_new_employee(query):
        """保留生产计数查询，将暂停点放在其返回之后，等待独立写事务提交后才放行同一请求的分页读取。"""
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
    assert page["total"] == 1 and [row["id"] for row in page["items"]] == [
        owner.business_id
    ]
    next_response = await client.get(path)
    assert next_response.status_code == 200
    page = next_response.json()["data"]
    assert page["total"] == 2 and {row["id"] for row in page["items"]} == {
        owner.business_id,
        new_id,
    }


async def test_search_session_device_as_displayed(site):
    """同一账号的浏览器和操作系统组成可复制设备名称，缺失一侧保留占位，两个本地化 OTHER 名称也可整体命中。"""
    client, db = site
    await setup(client)
    # 当前测试客户端也拥有有效会话，将其设备类型固定为不参与下列四组目标投影的 Firefox / Linux。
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
        page = (
            await client.get("/api/v1/account/sessions", params={"q": term})
        ).json()["data"]
        assert {item["id"] for item in page["items"]} == set(expected) and page[
            "total"
        ] == len(expected), term


async def test_single_identifier_filters_reject_ambiguous_inputs(site):
    """可选标识缺省与显式空值必须区分，重复标识和带空白的 UUID 均不能由传输框架选取或裁剪后接受。"""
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
            response = await client.get(
                path, params=[(name, value) for value in values]
            )
            assert (
                response.status_code == 400
                and response.json()["code"] == "INVALID_FILTER"
            ), (
                name,
                values,
                response.text,
            )
        response = await client.get(path)
        assert response.status_code == (
            400 if name == "sourceWorkspaceId" else 200
        ), path


async def test_invitation_filter_and_dto_share_request_time(site, monkeypatch):
    """在查询和序列化之间模拟邀请刚好到期，筛选与 DTO 必须遵循同一次请求取得的时间。"""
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
    assert page["total"] == 1 and [row["status"] for row in page["items"]] == [
        "PENDING"
    ]
