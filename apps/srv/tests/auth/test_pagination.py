"""为公开分页接口准备超过单页上限的用户和会话记录，核对页码、匹配总数、账号范围及时间并列时的稳定排序。"""

from datetime import timedelta
from uuid import uuid4

import httpx
from sqlalchemy import select

from veriq_server.db import User, UserSession
from veriq_server.service import digest, now
from test_auth import setup, login


async def test_users_filtered_direct_pages_and_caps(site):
    """按状态筛选后逐页遍历管理员用户列表，比对插入顺序与结果标识，并验证所有页共享相同的筛选与权限范围。"""
    c, db = site
    await setup(c)
    await login(c)
    expected = []
    async with db.sessions.begin() as s:
        admin = (await s.execute(select(User))).scalar_one()
        for index in range(105):
            uid = str(uuid4())
            s.add(
                User(
                    id=uid,
                    email=f"team-{index:03}@example.com",
                    display_name="Team User",
                    password_hash=admin.password_hash,
                    disabled=index % 2 == 0,
                    system_admin=False,
                    created_at=now(),
                )
            )
            if index % 2 == 0:
                expected.append(uid)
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
        await c.get("/api/v1/admin/users", params={"disabled": "false", "systemAdmin": "true"})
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
    own_ids = []
    async with db.sessions.begin() as s:
        admin = (await s.execute(select(User))).scalar_one()
        other = User(
            id=str(uuid4()),
            email="other@example.com",
            display_name="Other",
            password_hash=admin.password_hash,
            disabled=False,
            system_admin=False,
            created_at=created,
        )
        s.add(other)
        await s.flush()
        for index in range(105):
            uid = str(uuid4())
            own_ids.append(uid)
            s.add(
                UserSession(
                    id=uid,
                    user_id=admin.id,
                    token_hash=digest("owned-session-" + str(index)),
                    created_at=created,
                    expires_at=now() + timedelta(hours=1),
                )
            )
        s.add(
            UserSession(
                id=str(uuid4()),
                user_id=admin.id,
                token_hash=digest("expired-own-session"),
                created_at=created,
                expires_at=now() - timedelta(seconds=1),
            )
        )
        s.add(
            UserSession(
                id=str(uuid4()),
                user_id=other.id,
                token_hash=digest("foreign-session"),
                created_at=created,
                expires_at=now() + timedelta(hours=1),
            )
        )
    ids = []
    for number in range(1, 13):
        page = (await c.get("/api/v1/account/sessions", params={"size": 9, "page": number})).json()[
            "data"
        ]
        ids.extend(item["id"] for item in page["items"])
        assert page["total"] == 106 and page["totalPages"] == 12
    assert ids == sorted(own_ids) + [current] and len(ids) == len(set(ids))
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
    for path, query in [
        ("/api/v1/account/sessions", "当前会话"),
        (base + "/members", "所有者"),
        (base + "/agent/sessions", "shift"),
        (base + "/resources", "CATALOG"),
    ]:
        result = (await client.get(path, params={"size": 1, "q": query})).json()["data"]
        assert result["total"] == len(result["items"]) == 1, path


async def test_page_transaction_reads_membership_count_and_rows_in_one_snapshot(site):
    """列表请求建立一致读取快照后，并发新增的用户不能进入本次总数或数据，只能在后续独立请求中出现，
    避免计数和记录不一致。
    """
    from veriq_server.pagination import Page

    client, database = site
    await setup(client)
    await login(client)
    async with database.page_sessions.begin() as reader:
        owner = (await reader.scalars(select(User))).one()
        async with database.sessions.begin() as writer:
            writer.add(
                User(
                    id=str(uuid4()),
                    email="later@example.com",
                    display_name="Later",
                    password_hash=owner.password_hash,
                    disabled=False,
                    system_admin=False,
                    created_at=now(),
                )
            )
        query = select(User.id).order_by(User.id)
        rows, total = await Page().rows(reader, query)
        assert [uid for (uid,) in rows] == [owner.id] and total == 1
    async with database.page_sessions.begin() as reader:
        rows, total = await Page().rows(reader, query)
        assert len(rows) == total == 2


async def test_search_session_device_as_displayed(site):
    """同一账号的浏览器和操作系统组成可复制设备名称，缺失一侧保留占位，两个本地化 OTHER 名称也可整体命中。"""
    client, db = site
    await setup(client)
    # 当前测试客户端也拥有有效会话，将其设备类型固定为不参与下列四组目标投影的 Firefox / Linux。
    client.headers["User-Agent"] = "Mozilla/5.0 (X11; Linux x86_64) Firefox/123.0"
    await login(client)
    pairs = [("CHROME", "WINDOWS"), (None, "WINDOWS"), ("OTHER", "OTHER"), ("EDGE", None)]
    ids = [str(uuid4()) for _ in pairs]
    async with db.sessions.begin() as session:
        owner = (await session.scalars(select(User))).one()
        for uid, (browser, system) in zip(ids, pairs, strict=True):
            session.add(
                UserSession(
                    id=uid,
                    user_id=owner.id,
                    token_hash=digest(uid),
                    created_at=now(),
                    expires_at=now() + timedelta(hours=1),
                    browser=browser,
                    operating_system=system,
                )
            )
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
            response = await client.get(path, params=[(name, value) for value in values])
            assert response.status_code == 400 and response.json()["code"] == "INVALID_FILTER", (
                name,
                values,
                response.text,
            )
        response = await client.get(path)
        assert response.status_code == (400 if name == "sourceWorkspaceId" else 200), path


async def test_invitation_filter_and_dto_share_request_time(site, monkeypatch):
    """在查询和序列化之间模拟邀请刚好到期，筛选与 DTO 必须遵循同一次请求取得的时间。"""
    from test_workspace import invite, workspace
    from veriq_server import workspace_drf
    from veriq_server.db import WorkspaceInvite

    client, db = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    await invite(client, ws, "boundary@example.com")
    cutoff = now() - timedelta(seconds=1)
    async with db.sessions.begin() as session:
        invitation = (await session.scalars(select(WorkspaceInvite))).one()
        invitation.expires_at = cutoff
    observations = iter((cutoff - timedelta(microseconds=1), cutoff))
    monkeypatch.setattr(workspace_drf, "now", lambda: next(observations))
    response = await client.get(
        f"/api/v1/workspaces/{ws}/invitations", params={"status": "PENDING"}
    )
    page = response.json()["data"]
    assert page["total"] == 1 and [row["status"] for row in page["items"]] == ["PENDING"]
