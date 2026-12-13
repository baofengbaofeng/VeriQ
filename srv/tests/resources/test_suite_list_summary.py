"""Exercise suite list summaries through the authorized resource HTTP entry point."""

from employee_fixture import client, login, new_member, setup, workspace
from srv.core.validation import validate_api
from test_publish import create, publish, published


async def test_suite_list_distinguishes_saved_draft_from_latest_published_version(site):
    owner, db = site
    await setup(owner)
    await login(owner)
    ws = await workspace(owner)
    foreign = await workspace(owner, "other")
    await new_member(owner, ws)
    catalog, _, _ = await publish(owner, db, await create(owner, ws))
    case = {
        "schemaVersion": "1.0",
        "caseKey": "read",
        "title": "Read",
        "kind": "READ",
        "roleKey": "user",
        "catalogVersionId": catalog["id"],
        "steps": [{"id": "open", "action": "goto", "path": "/"}],
    }
    case_id = await published(owner, db, ws, "read", "CASE", case)
    second_case = {**case, "caseKey": "second", "title": "Second"}
    second_id = await published(owner, db, ws, "second", "CASE", second_case)
    content = {
        "kind": "SUITE",
        "document": {"schemaVersion": "1.0", "cases": [{"versionId": case_id}]},
    }
    empty_content = {
        **content,
        "document": {
            "schemaVersion": "1.0",
            "cases": [{"versionId": "00000000-0000-4000-8000-000000000000"}],
        },
    }
    empty_path = await create(owner, ws, "a-empty-suite", empty_content)
    cases = content["document"]["cases"]
    path = await create(owner, ws, "b-published-suite", content)
    url = f"/api/v1/workspaces/{ws}/resources"

    # A case counts steps, even when the same version is already referenced by a suite.
    case_page = await owner.get(url, params={"kind": "CASE"})
    assert case_page.status_code == 200, case_page.text
    listed = case_page.json()["data"]["items"]
    assert {item["key"] for item in listed} == {"read", "second"}
    for item in listed:
        assert not validate_api("ResourceDTO", item)
        assert "suiteSummary" not in item
        assert item["caseSummary"]["draftStepCount"] == 1
        assert item["caseSummary"]["latestPublishedVersion"]["stepCount"] == 1
        assert item["caseSummary"]["hasUnpublishedChanges"] is False

    async def summary(c, *, page=1):
        response = await c.get(url, params={"kind": "SUITE", "size": 1, "page": page})
        assert response.status_code == 200, response.text
        result = response.json()["data"]
        assert result["total"] == 2
        (item,) = result["items"]
        assert item["id"] == (path if page == 1 else empty_path).rsplit("/", 1)[1]
        assert not validate_api("ResourceDTO", item)
        return item["suiteSummary"]

    empty = (await owner.get(empty_path + "/draft")).json()["data"]
    assert await summary(owner, page=2) == {
        "draftCaseCount": 0,
        "draftUpdatedAt": empty["updatedAt"],
        "hasUnpublishedChanges": False,
    }
    version, _, _ = await publish(owner, db, path)
    draft = (await owner.get(path + "/draft")).json()["data"]
    expected = {
        "draftCaseCount": 1,
        "draftUpdatedAt": draft["updatedAt"],
        "hasUnpublishedChanges": False,
        "latestPublishedVersion": {
            "versionNo": version["versionNo"],
            "publishedAt": version["publishedAt"],
            "caseCount": 1,
        },
    }
    assert await summary(owner) == expected
    cases.append({"versionId": second_id})
    saved = await owner.put(
        path + "/draft", json={"revision": draft["revision"], "content": content}
    )
    assert saved.status_code == 200, saved.text
    expected.update(
        draftCaseCount=2,
        draftUpdatedAt=saved.json()["data"]["updatedAt"],
        hasUnpublishedChanges=True,
    )
    async with client(owner, "member@example.com") as viewer:
        assert await summary(viewer) == expected
        assert (
            await viewer.get(url.replace(ws, foreign), params={"kind": "SUITE"})
        ).status_code == 403
    assert "suiteSummary" not in (await owner.get(path)).json()["data"]

    second_version, _, _ = await publish(owner, db, path)
    expected.update(
        hasUnpublishedChanges=False,
        latestPublishedVersion={
            "versionNo": 2,
            "publishedAt": second_version["publishedAt"],
            "caseCount": 2,
        },
    )
    assert await summary(owner) == expected
