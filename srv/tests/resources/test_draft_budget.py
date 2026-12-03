"""Use the real control plane and dedicated MySQL to verify the dataset canonical-byte limit.

Per-resource-kind request envelopes, preventing clients from loosening them independently.
"""

from test_auth import setup, login
from test_workspace import workspace
from srv.core.contracts import canonical_bytes

_CATALOG = {
    "kind": "ELEMENT_CATALOG",
    "document": {
        "schemaVersion": "1.0",
        "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
    },
}


async def _create(c, ws, key="catalog", content=None):
    """Obtain the real resource path for later saves through the resource-create endpoint.

    Follow the current session's and workspace's authentication and request validation.
    """
    data = content or _CATALOG
    response = await c.post(
        f"/api/v1/workspaces/{ws}/resources",
        json={"kind": data["kind"], "key": key, "name": key, "content": data},
    )
    assert response.status_code == 201
    return f"/api/v1/workspaces/{ws}/resources/{response.json()['data']['id']}"


async def test_dataset_draft_budget_accepts_ten_mib_and_preserves_failed_revision(site):
    """A real request crosses the default transport limit and lands exactly at the dataset's canonical-byte boundary.

    An over-limit write cannot change persisted content or revision.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    data = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"value": "string"},
            "rows": [{"key": "sample", "values": {"value": ""}}],
        },
    }
    values = data["document"]["rows"][0]["values"]
    limit = 10 * 1024 * 1024
    remaining = limit - len(canonical_bytes(data))
    small_path = await _create(c, ws, "initial", data)
    values["value"] = "a" * (3 * 1024 * 1024)
    saved = await c.put(small_path + "/draft", json={"revision": 1, "content": data})
    assert saved.status_code == 200

    values["value"] = "数" * (remaining // 3) + "a" * (remaining % 3)
    assert len(canonical_bytes(data)) == limit
    path = await _create(c, ws, "ten-mib", data)
    saved = (await c.get(path + "/draft")).json()["data"]
    assert saved["revision"] == 1 and saved["content"] == data

    values["value"] = "据" + values["value"][1:]
    updated = await c.put(path + "/draft", json={"revision": 1, "content": data})
    assert updated.status_code == 200
    assert updated.json()["data"]["revision"] == 2
    values["value"] += "x"
    rejected = await c.put(path + "/draft", json={"revision": 2, "content": data})
    assert rejected.status_code == 413 and rejected.json()["code"] == "BODY_TOO_LARGE"
    values["value"] = values["value"][:-1]
    saved = (await c.get(path + "/draft")).json()["data"]
    assert saved["revision"] == 2 and saved["content"] == data


async def test_non_dataset_write_envelope_remains_bounded(site):
    """Resource write paths still limit request bodies by document kind.

    The enlarged dataset entry point does not allow other resources to use extra envelope size.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await _create(c, ws)
    payloads = (
        (
            "POST",
            f"/api/v1/workspaces/{ws}/resources",
            {"kind": _CATALOG["kind"], "key": "another", "name": "Another", "content": _CATALOG},
        ),
        ("PUT", path + "/draft", {"revision": 1, "content": _CATALOG}),
    )
    for method, url, payload in payloads:
        body = canonical_bytes(payload).ljust(2 * 1024 * 1024 + 4097)
        response = await c.request(
            method, url, content=body, headers={"Content-Type": "application/json"}
        )
        assert response.status_code == 413 and response.json()["code"] == "BODY_TOO_LARGE"

    declared_dataset = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"value": "string"},
            "rows": [{"key": "sample", "values": {"value": "sample"}}],
        },
    }
    body = canonical_bytes({"revision": 1, "content": declared_dataset}).ljust(
        2 * 1024 * 1024 + 4097
    )
    response = await c.put(
        path + "/draft", content=body, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 422 and response.json()["code"] == "INVALID_RESOURCE_DOCUMENT"
    assert (await c.get(path + "/draft")).json()["data"]["revision"] == 1
