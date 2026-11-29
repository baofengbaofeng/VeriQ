"""资源页查询经真实 HTTP 检验搜索先于分页、总数与权限范围，并覆盖统一页码契约。"""

import pytest
from sqlalchemy import update
from test_auth import login, setup
from test_publish import CATALOG, create
from test_workspace import client, new_member, workspace

from veriq_server.db import Resource


async def test_resource_pages_filter_before_offset_and_count_only_authorized_matches(site):
    """直接请求第二页仍在完整匹配范围内计算总数，其他工作区、种类和状态均不能挤占结果或泄露计数。"""
    owner, db = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    foreign = await workspace(owner, "foreign")
    member_id = await new_member(owner, ws)
    for key in ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]:
        await create(owner, ws, key)
    await create(owner, foreign, "beta")
    await create(
        owner,
        ws,
        "beta-data",
        {
            "kind": "DATASET",
            "document": {
                "schemaVersion": "2.0",
                "shape": "TABLE",
                "fields": {},
                "source": {"kind": "STATIC", "rows": []},
            },
        },
    )
    async with db.sessions.begin() as session:
        await session.execute(
            update(Resource)
            .where(Resource.workspace_id == ws, Resource.key.in_(["beta", "gamma"]))
            .values(name="Needle result")
        )
        await session.execute(
            update(Resource)
            .where(Resource.workspace_id == ws, Resource.key == "alpha")
            .values(name="Needle archived", status="ARCHIVED")
        )
        await session.execute(
            update(Resource)
            .where(Resource.workspace_id == foreign, Resource.key == "beta")
            .values(name="Needle foreign")
        )
        await session.execute(
            update(Resource)
            .where(Resource.workspace_id == ws, Resource.key == "beta-data")
            .values(name="Needle dataset")
        )
        await session.execute(
            update(Resource)
            .where(Resource.workspace_id == ws, Resource.key == "zeta")
            .values(name="Needle published", status="PUBLISHED")
        )
    url = f"/api/v1/workspaces/{ws}/resources"
    params = {"kind": "ELEMENT_CATALOG", "status": "DRAFT", "q": " NEEDLE ", "size": 1}
    async with client(owner, "member@example.com") as viewer:
        response = await viewer.get(url, params={**params, "page": 2})
        assert response.status_code == 200, response.text
        data = response.json()["data"]
        assert data["total"] == 2 and data["page"] == 2 and data["size"] == 1
        assert [item["key"] for item in data["items"]] == ["gamma"]
        assert data["totalPages"] == 2
        data = (await viewer.get(url, params={**params, "page": 99})).json()["data"]
        assert data["items"] == [] and data["total"] == 2 and data["page"] == 99
        assert (
            await viewer.get(url.replace(ws, foreign), params={"page": 1, "size": 1})
        ).status_code == 403
        data = (await viewer.get(url, params={**params, "status": "ARCHIVED"})).json()["data"]
        assert data["total"] == 1 and data["items"][0]["key"] == "alpha"
        data = (await viewer.get(url, params={**params, "status": "PUBLISHED"})).json()["data"]
        assert data["total"] == 1 and data["items"][0]["key"] == "zeta"
        data = (await viewer.get(url, params={"page": 1, "q": "absent"})).json()["data"]
        assert data["items"] == [] and data["total"] == 0 and data["size"] == 25
        revoked = await owner.put(
            f"/api/v1/workspaces/{ws}/members/{member_id}",
            json={"role": "VIEWER", "status": "DISABLED"},
        )
        assert revoked.status_code == 200, revoked.text
        rejected = await viewer.get(url, params={**params, "page": 1})
        assert rejected.status_code == 403, rejected.text
        assert "data" not in rejected.json()


async def test_resource_page_search_treats_sql_wildcards_as_literal_text_and_rejects_cursor(site):
    """名称中的百分号、下划线、转义符和引号只按字面匹配，旧游标和旧页容量返回统一错误码。"""
    owner, db = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    for key in ["a", "b", "c"]:
        await create(owner, ws, key, CATALOG)
    async with db.sessions.begin() as session:
        await session.execute(
            update(Resource)
            .where(Resource.workspace_id == ws, Resource.key == "b")
            .values(name="中文 50%_/'\\ needle")
        )
        await session.execute(
            update(Resource)
            .where(Resource.workspace_id == ws, Resource.key == "c")
            .values(name="Café 😀")
        )
    url = f"/api/v1/workspaces/{ws}/resources"
    for query in ["%", "_", "/", "'", "\\", "中文"]:
        response = await owner.get(url, params={"q": query})
        assert response.status_code == 200, (query, response.text)
        data = response.json()["data"]
        assert data["total"] == 1 and [row["key"] for row in data["items"]] == ["b"]
    for query, expected in [("CAFÉ", ["c"]), ("é", ["c"]), ("😀", ["c"]), ("cafe", [])]:
        response = await owner.get(url, params={"q": query})
        assert response.status_code == 200, (query, response.text)
        data = response.json()["data"]
        assert data["total"] == len(expected) and [row["key"] for row in data["items"]] == expected
    for name, query, expected in [
        ("İSTANBUL", "İSTANBUL", ["c"]),
        ("Straẞe", "Straẞe", ["c"]),
        ("Straẞe", "straße", ["c"]),
        ("Ａ", "a", ["a"]),
        ("Ａ", "ａ", ["c"]),
        ("Ⓐ", "a", ["a"]),
    ]:
        async with db.sessions.begin() as session:
            await session.execute(
                update(Resource)
                .where(Resource.workspace_id == ws, Resource.key == "c")
                .values(name=name)
            )
        response = await owner.get(url, params={"q": query})
        assert response.status_code == 200, (query, response.text)
        data = response.json()["data"]
        assert data["total"] == len(expected) and [row["key"] for row in data["items"]] == expected
    all_items = (await owner.get(url, params={"size": 100, "q": " "})).json()["data"]
    assert all_items["total"] == 3 and len(all_items["items"]) == 3
    for legacy in ({"limit": 1}, {"cursor": "legacy"}):
        rejected = await owner.get(url, params=legacy)
        assert rejected.status_code == 400 and rejected.json()["code"] == "INVALID_PAGE"
    unicode_name = "😀" * 160
    created = await owner.post(
        url,
        json={
            "kind": "ELEMENT_CATALOG",
            "key": "unicode",
            "name": unicode_name,
            "content": CATALOG,
        },
    )
    assert created.status_code == 201, created.text
    data = (await owner.get(url, params={"q": unicode_name})).json()["data"]
    assert data["total"] == 1 and data["items"][0]["name"] == unicode_name


@pytest.mark.parametrize(
    "params,code",
    [
        ({"page": "0"}, "INVALID_PAGE"),
        ({"page": "-1"}, "INVALID_PAGE"),
        ({"page": "1.5"}, "INVALID_PAGE"),
        ({"page": "9007199254740992"}, "INVALID_PAGE"),
        ({"size": "0"}, "INVALID_PAGE"),
        ({"size": "101"}, "INVALID_PAGE"),
        ({"page": "1", "limit": "2"}, "INVALID_PAGE"),
        ({"size": "1", "cursor": "anything"}, "INVALID_PAGE"),
        ({"page": "1", "status": "ACTIVE"}, "INVALID_FILTER"),
        ({"page": "1", "kind": "unknown"}, "INVALID_FILTER"),
        ({"q": "x" * 255}, "INVALID_FILTER"),
        ({"q": "😀" * 255}, "INVALID_FILTER"),
    ],
)
async def test_resource_pages_reject_invalid_or_mixed_queries(site, params, code):
    """页码和大小的非法值及游标混用返回稳定错误，完整筛选校验也不能被新增分页入口绕过。"""
    owner, _ = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    response = await owner.get(f"/api/v1/workspaces/{ws}/resources", params=params)
    assert response.status_code == 400, response.text
    assert response.json()["code"] == code
