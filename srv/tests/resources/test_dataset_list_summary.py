"""Resource-list summaries read the saved draft and compare it with the latest published revision.

Tests verify visible results through real workspace, resource, and publish endpoints.
"""

from test_auth import login, setup
from test_http_datasets import config
from test_publish import create, publish
from test_workspace import client, new_member, workspace


async def test_dataset_list_projects_current_saved_draft_and_publication_state(site):
    """Saving produces an unpublished-changes hint, publishing the current revision clears it.

    Saving again makes the list show the new scale and the draft's actual save time.
    """
    owner, db = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    url = f"/api/v1/workspaces/{ws}/resources"
    doc = {
        "schemaVersion": "2.0",
        "shape": "TABLE",
        "fields": {"label": {"type": "string", "required": True, "nullable": False}},
        "source": {"kind": "STATIC", "rows": []},
    }
    content = {"kind": "DATASET", "document": doc}
    path = await create(owner, ws, "dataset", content)

    async def current():
        """After each write or publish step, request the dataset list again.

        Check the step's result using the draft scale and publication state returned by the list.
        """
        response = await owner.get(url, params={"kind": "DATASET"})
        assert response.status_code == 200, response.text
        return response.json()["data"]["items"][0]

    initial = (await owner.get(path + "/draft")).json()["data"]
    expected = {
        "format": "STATIC_TABLE",
        "fieldCount": 1,
        "entryCount": 0,
        "lastSavedAt": initial["updatedAt"],
        "hasUnpublishedChanges": False,
    }
    assert (await current())["datasetSummary"] == expected

    # After the draft is saved there is still no publish pointer, but the hint must appear. Publishing the
    # same revision should clear only the hint without changing the draft's save time.
    doc["source"]["rows"].append({"key": "record", "values": {"label": "Hidden row value"}})
    saved = await owner.put(path + "/draft", json={"revision": 1, "content": content})
    assert saved.status_code == 200, saved.text
    expected.update(
        entryCount=1, lastSavedAt=saved.json()["data"]["updatedAt"], hasUnpublishedChanges=True
    )
    item = await current()
    assert item["status"] == "DRAFT" and item["datasetSummary"] == expected
    version, _, _ = await publish(owner, db, path)
    item = await current()
    assert item["status"] == "PUBLISHED" and item["latestVersionId"] == version["id"]
    assert item["datasetSummary"] == {**expected, "hasUnpublishedChanges": False}

    # The published resource stays published; the list switches to the updated draft scale, while the
    # publish pointer still targets the old published version.
    doc["source"]["rows"].append({"key": "second", "values": {"label": "Another hidden row"}})
    saved = await owner.put(path + "/draft", json={"revision": 2, "content": content})
    assert saved.status_code == 200, saved.text
    expected.update(entryCount=2, lastSavedAt=saved.json()["data"]["updatedAt"])
    item = await current()
    assert item["status"] == "PUBLISHED" and item["latestVersionId"] == version["id"]
    assert item["datasetSummary"] == expected
    assert "Hidden row value" not in str(item)
    assert "datasetSummary" not in (await owner.get(path)).json()["data"]


async def test_dataset_summary_preserves_pages_legacy_shape_and_workspace_access(site):
    """The cursor returns only datasets matched in this workspace.

    V1 is computed as a static table, while tree and remote datasets keep their own counting semantics.
    """
    owner, _ = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    foreign = await workspace(owner, "foreign")
    await new_member(owner, ws)
    legacy = {
        "schemaVersion": "1.0",
        "columns": {"label": "string"},
        "rows": [{"key": "one", "values": {"label": "Legacy"}}],
    }
    await create(owner, ws, "legacy", {"kind": "DATASET", "document": legacy})
    await create(owner, foreign, "legacy", {"kind": "DATASET", "document": legacy})
    await create(owner, ws)
    tree = {
        "schemaVersion": "2.0",
        "shape": "TREE",
        "fields": {},
        "source": {
            "kind": "STATIC",
            "rows": [{"key": "root", "values": {}, "parentKey": None, "order": 0}],
        },
    }
    await create(owner, ws, "tree", {"kind": "DATASET", "document": tree})
    remote = config()
    await create(owner, ws, "remote-table", {"kind": "DATASET", "document": remote})
    remote["shape"] = "TREE"
    remote["source"]["mapping"].update(parentKey="/parent", order="/order")
    await create(owner, ws, "remote-tree", {"kind": "DATASET", "document": remote})

    url = f"/api/v1/workspaces/{ws}/resources"
    async with client(owner, "@".join(("member", "example.com"))) as viewer:
        # The viewer inherits the same workspace's draft-read permission. Cross-workspace access fails at the
        # precondition and cannot obtain resource information indirectly from statistics.
        assert (
            await viewer.get(url.replace(ws, foreign), params={"kind": "DATASET"})
        ).status_code == 403
        params = {"kind": "DATASET", "size": 2}
        first = (await viewer.get(url, params=params)).json()["data"]
        second = (await viewer.get(url, params={**params, "page": 2})).json()["data"]
        assert second["total"] == 4 and second["totalPages"] == 2
        items = first["items"] + second["items"]
        assert [item["key"] for item in items] == ["legacy", "remote-table", "remote-tree", "tree"]
        assert all(item["workspaceId"] == ws for item in items)
        legacy_summary, http_table, http_tree, static_tree = (
            item["datasetSummary"] for item in items
        )
        assert (
            legacy_summary["format"],
            legacy_summary["fieldCount"],
            legacy_summary["entryCount"],
        ) == ("STATIC_TABLE", 1, 1)
        assert (static_tree["format"], static_tree["fieldCount"], static_tree["entryCount"]) == (
            "STATIC_TREE",
            0,
            1,
        )
        for http, format_name in [(http_table, "HTTP_TABLE"), (http_tree, "HTTP_TREE")]:
            assert http["format"] == format_name and http["fieldCount"] == 1
            assert "entryCount" not in http
        catalog_page = (await viewer.get(url, params={"kind": "ELEMENT_CATALOG"})).json()["data"]
        assert len(catalog_page["items"]) == 1 and "datasetSummary" not in catalog_page["items"][0]
