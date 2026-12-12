"""Resource-page queries use real HTTP to verify that search precedes pagination, the total, and the permission scope.

Covering the unified page contract.
"""

import pytest
from employee_fixture import client, login, new_member, setup, workspace
from test_publish import CATALOG, create

from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.resources.models import ResourceRow


async def test_resource_pages_filter_before_offset_and_count_only_authorized_matches(site):
    """Requesting the second page directly still computes the total over the full match set.

    Other workspaces, kinds, and statuses cannot crowd out results or leak counts.
    """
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
    alias = orm_alias(db.settings)
    resources = ResourceRow.objects.using(alias)
    scoped = resources.filter(workspace_id=ws)

    def seed_search_names():
        scoped.filter(key__in=["beta", "gamma"]).update(name="Needle result")
        scoped.filter(key="alpha").update(name="Needle archived", status="ARCHIVED")
        resources.filter(workspace_id=foreign, key="beta").update(name="Needle foreign")
        scoped.filter(key="beta-data").update(name="Needle dataset")
        scoped.filter(key="zeta").update(name="Needle published", status="PUBLISHED")

    await run_orm_transaction(alias, seed_search_names, lock_installation=True)
    url = f"/api/v1/workspaces/{ws}/resources"
    params = {"kind": "ELEMENT_CATALOG", "status": "DRAFT", "q": " NEEDLE ", "size": 1}
    async with client(owner, "member@example.com") as viewer:
        response = await viewer.get(url, params={**params, "page": 2})
        assert response.status_code == 200, response.text
        data = response.json()["data"]
        assert data["total"] == 2 and data["page"] == 2 and data["size"] == 1
        assert [item["key"] for item in data["items"]] == ["beta"]
        ascending = await viewer.get(url, params={**params, "sort": "status:asc,createdAt:asc"})
        assert ascending.json()["data"]["items"][0]["key"] == "beta"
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
    """Percent signs, underscores, escape characters, and quotes in names match only literally.

    Legacy cursors and old page sizes return the unified error code.
    """
    owner, db = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    for key in ["a", "b", "c"]:
        await create(owner, ws, key, CATALOG)
    alias = orm_alias(db.settings)
    scoped = ResourceRow.objects.using(alias).filter(workspace_id=ws)

    def seed_literal_names():
        scoped.filter(key="b").update(name="中文 50%_/'\\ needle")
        scoped.filter(key="c").update(name="Café 😀")

    await run_orm_transaction(alias, seed_literal_names, lock_installation=True)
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
        await run_orm_transaction(
            alias, lambda: scoped.filter(key="c").update(name=name), lock_installation=True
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
    """Invalid page and size values and cursor mixing return stable errors.

    The complete filter validation cannot be bypassed by the new pagination entry point.
    """
    owner, _ = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    response = await owner.get(f"/api/v1/workspaces/{ws}/resources", params=params)
    assert response.status_code == 400, response.text
    assert response.json()["code"] == code
