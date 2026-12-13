"""Use the same data fixtures as the compiler to confirm the server draft endpoint accepts valid structures.

Leaving business validation of row values and tree relations to the existing trusted compilation step.
"""

import json
from io import BytesIO
from pathlib import Path

import pytest
from employee_fixture import accept, invite, login, new_member, setup, workspace
from test_publish import create, publish
from employee_fixture import client as member_client
from rest_framework.exceptions import ParseError

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction

from srv.core.problem import Problem
from srv.resources.services.resource import check_document
from srv.resources.resource_drf import CreateResource, ResourceDraftDetails
from srv.table_queries.table_query_drf import TableImportPreview

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = json.loads(
    (ROOT / "packages/contracts/fixtures/datasets.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("fixture", FIXTURES, ids=[fixture["name"] for fixture in FIXTURES])
def test_dataset_document_structure(fixture):
    """Standard resource validation should recognize the new table, tree, and empty collection forms.

    It must reject saving when a tree row lacks an order or a table carries tree attributes.
    """
    content = {"kind": "DATASET", "document": fixture["document"]}
    if fixture.get("invalidStructure"):
        with pytest.raises(Problem) as error:
            check_document("DATASET", content)
        assert error.value.code == "INVALID_RESOURCE_DOCUMENT"
    else:
        check_document("DATASET", content)


def test_dataset_parsers_preserve_decimal_values():
    """Run the configured DRF parsers on raw literals, before schema validation or database access."""
    for view in (CreateResource, ResourceDraftDetails, TableImportPreview):
        parser = view().get_parsers()[0]
        key = "dataset" if view is TableImportPreview else "content"
        raw = '{"' + key + '":{"kind":"DATASET","nested":[VALUE]}}'
        for literal in ("1e-5000", "0.10000000000000001", "0.99999999999999999", "1e999"):
            with pytest.raises(ParseError):
                parser.parse(BytesIO(raw.replace("VALUE", literal).encode()))
        safe = raw.replace("VALUE", '0.1,1.00,1e3,"1e-5000"')
        assert parser.parse(BytesIO(safe.encode()))[key]["nested"] == [0.1, 1, 1000, "1e-5000"]
        invalid = raw.replace("VALUE", '"ÿ"').encode("latin-1")
        with pytest.raises(ParseError):
            parser.parse(BytesIO(invalid), parser_context={"encoding": "latin-1"})
    other = b'{"content":{"kind":"CASE","amount":0.99999999999999999}}'
    assert CreateResource().get_parsers()[0].parse(BytesIO(other))["content"]["amount"] == 1
    non_dataset = b'{"content":{"kind":"CASE","name":"\xff"}}'
    parsed = (
        CreateResource()
        .get_parsers()[0]
        .parse(BytesIO(non_dataset), parser_context={"encoding": "latin-1"})
    )
    assert parsed["content"]["name"] == "ÿ"


async def test_dataset_number_fidelity(site):
    """Reject lossy wire numbers before preflight, resource creation or draft replacement.

    A valid draft provides the baseline for both stored state and successful write audits.
    """
    client, db = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    base = f"/api/v1/workspaces/{ws}"
    document = {
        "schemaVersion": "2.0",
        "shape": "TABLE",
        "fields": {"amount": {"type": "number", "required": True, "nullable": False}},
        "source": {"kind": "STATIC", "rows": [{"key": "a", "values": {"amount": 0.1}}]},
    }
    content = {"kind": "DATASET", "document": document}
    draft = (await create(client, ws, "original", content)) + "/draft"
    before = (await client.get(draft)).json()["data"]
    writes = AuditRow.objects.using(orm_alias(db.settings)).filter(
        workspace_id=ws, action__in=["resource.created", "resource.draft_updated"]
    )
    assert await writes.acount() == 1
    preview = {
        "dataset": document,
        "columns": [{"header": "Amount", "field": "amount", "type": "number"}],
    }
    create_body = {"key": "extra", "name": "Extra", "kind": "DATASET", "content": content}
    for method, path, body in (
        ("POST", base + "/table-queries/import-preview", preview),
        ("POST", base + "/resources", create_body),
        ("PUT", draft, {"revision": before["revision"], "content": content}),
    ):
        for literal in ("1e-5000", "0.10000000000000001", "0.99999999999999999"):
            response = await client.request(
                method,
                path,
                content=json.dumps(body).replace("0.1", literal),
                headers={"Content-Type": "application/json"},
            )
            assert response.status_code == 400, response.text
            assert response.json()["code"] == "INVALID_REQUEST"
        nontext = await client.request(
            method,
            path,
            content=json.dumps(body),
            headers={"Content-Type": "application/json; charset=base64"},
        )
        assert nontext.status_code == 400, nontext.text
        invalid_utf8 = json.dumps(body).replace('"a"', '"ÿ"').encode("latin-1")
        response = await client.request(
            method,
            path,
            content=invalid_utf8,
            headers={"Content-Type": "application/json; charset=latin-1"},
        )
        assert response.status_code == 400, response.text
        assert response.json()["code"] == "INVALID_REQUEST"
    assert (await client.get(draft)).json()["data"] == before
    assert (await client.get(base + "/resources")).json()["data"]["total"] == 1
    assert await writes.acount() == 1


def test_legacy_dataset_document():
    """The previous contract version's formal sample still passes validation through the original resource endpoint.

    Column declarations and rows remain at the same level to stay compatible with published assets.
    """
    sample = ROOT / "fixtures/sample-workspace/assets/dataset.json"
    check_document("DATASET", json.loads(sample.read_text(encoding="utf-8")))


async def _copy_fixture(site, content):
    """Reuse the real workspace and publish endpoint to prepare a frozen source.

    The target operation receives only a version identifier with no test shortcut that injects a document.
    """

    client, db = site
    await setup(client)
    await login(client)
    source = await workspace(client, "source")
    target = await workspace(client, "target")
    path = await create(client, source, "original", content)
    version, _, _ = await publish(client, db, path)
    route = f"/api/v1/workspaces/{target}/resources/dataset-copies"
    body = {
        "sourceWorkspaceId": source,
        "sourceDatasetVersionId": version["id"],
        "key": "copy",
        "name": "Independent copy",
    }
    return route, path, body


async def test_copy_dataset_checks_both_workspaces(site):
    """When both tenants have membership, withdraw download and edit capability respectively.

    Listing and writing are both rejected before reading source information.
    """
    owner, _ = site
    content = json.loads((ROOT / "fixtures/sample-workspace/assets/dataset.json").read_text())
    route, _, body = await _copy_fixture(site, content)
    source = body["sourceWorkspaceId"]
    target = route.split("/")[4]
    invalid = await owner.post(route, json={**body, "name": " \t "})
    assert invalid.status_code == 400 and invalid.json()["code"] == "INVALID_REQUEST"
    email = "member@example.com"
    uid = await new_member(owner, source, email, "VIEWER")
    token = await invite(owner, target, email, "EDITOR")
    async with member_client(owner, email) as member:
        assert (await accept(member, token)).status_code == 200
        for source_role, target_role in [("VIEWER", "EDITOR"), ("EXECUTOR", "VIEWER")]:
            for ws, role in [(source, source_role), (target, target_role)]:
                result = await owner.put(
                    f"/api/v1/workspaces/{ws}/members/{uid}",
                    json={"role": role, "status": "ACTIVE"},
                )
                assert result.status_code == 200
            assert (
                await member.get(route, params={"sourceWorkspaceId": source})
            ).status_code == 403
            assert (await member.post(route, json=body)).status_code == 403
    assert (await owner.get(route.rsplit("/", 1)[0])).json()["data"]["items"] == []


@pytest.mark.parametrize("legacy", [True, False])
async def test_copy_dataset_is_independent(site, legacy):
    """After creating a copy from a published version, modify the source draft.

    The target retains the original content; neither a duplicate key nor a forged source may leave partial results.
    """
    client, db = site
    legacy_content = json.loads(
        (ROOT / "fixtures/sample-workspace/assets/dataset.json").read_text()
    )
    v2 = {"kind": "DATASET", "document": FIXTURES[0]["document"]}
    content, changed = (legacy_content, v2) if legacy else (v2, legacy_content)
    route, source_path, body = await _copy_fixture(site, content)
    source = body["sourceWorkspaceId"]

    index = await client.get(route, params={"sourceWorkspaceId": source, "q": "ORIGINAL"})
    assert index.status_code == 200
    assert index.json()["data"] == {
        "items": [
            {
                "resourceId": source_path.rsplit("/", 1)[1],
                "key": "original",
                "name": "original",
                "versionId": body["sourceDatasetVersionId"],
                "versionNo": 1,
            }
        ],
        "page": 1,
        "size": 25,
        "total": 1,
        "totalPages": 1,
    }
    # First make the source draft differ from the published body, so an implementation that misreads the
    # draft cannot pass content assertions even if it generates a new resource identifier.
    assert (
        await client.put(source_path + "/draft", json={"revision": 1, "content": changed})
    ).status_code == 200
    created = await client.post(route, json=body)
    assert created.status_code == 201, created.text
    resource = created.json()["data"]
    assert resource["id"] != source_path.rsplit("/", 1)[1] and resource["status"] == "DRAFT"
    next_version, _, _ = await publish(client, db, source_path)
    assert next_version["content"] == changed
    page_two = await client.get(
        route, params={"sourceWorkspaceId": source, "q": "ORIGINAL", "page": 2, "size": 1}
    )
    page_data = page_two.json()["data"]
    assert (page_data["total"], page_data["totalPages"]) == (2, 2)
    assert page_data["items"][0]["versionId"] == next_version["id"]
    alias = orm_alias(db.settings)
    audits = AuditRow.objects.using(alias)
    observed = await run_orm_transaction(
        alias, lambda: audits.get(business_id=page_two.headers["X-Request-Id"])
    )
    assert observed.action == "http.cookie.200.get.dataset-copies"
    assert observed.workspace_id == route.split("/")[4] != source
    base = route.rsplit("/", 1)[0]
    draft = (await client.get(f"{base}/{resource['id']}/draft")).json()["data"]
    assert draft["content"] == content and draft["revision"] == 1
    assert (await client.post(route, json=body)).status_code == 409
    wrong = {**body, "sourceWorkspaceId": resource["workspaceId"], "key": "other"}
    assert (await client.post(route, json=wrong)).status_code == 404
    assert (await client.get(base)).json()["data"]["items"] == [resource]
    logs = (await client.get(f"/api/v1/workspaces/{resource['workspaceId']}/audit")).json()["data"][
        "items"
    ]
    event = next(row for row in logs if row["action"] == "dataset.copied")
    assert (
        event["targetId"] == resource["id"] and body["sourceDatasetVersionId"] not in event.values()
    )

    def check_audit():
        created_event = audits.get(target_id=resource["id"], action="resource.created")
        assert not created_event.has_source_version_id
        event = audits.get(workspace_id=resource["workspaceId"], action="dataset.copied")
        assert event.target_id == resource["id"] and event.has_source_version_id
        assert event.source_version_id == body["sourceDatasetVersionId"]

    await run_orm_transaction(alias, check_audit)


async def test_dataset_copy_discovery_paginates_only_source_dataset_versions(site):
    """Pagination exposes only dataset-version metadata of the specified workspace.

    It cannot list unpublished drafts or other kinds, or reuse another source's cursor.
    """
    client, db = site
    content = {"kind": "DATASET", "document": FIXTURES[0]["document"]}
    route, source_path, body = await _copy_fixture(site, content)
    source = body["sourceWorkspaceId"]
    await create(client, source, "unpublished", content)
    catalog = await create(client, source)
    other_kind, _, _ = await publish(client, db, catalog)
    assert (
        await client.post(route, json={**body, "sourceDatasetVersionId": other_kind["id"]})
    ).status_code == 404
    await client.put(source_path + "/draft", json={"revision": 1, "content": content})
    second, _, _ = await publish(client, db, source_path)
    query = {"sourceWorkspaceId": source, "size": 1}
    first = (await client.get(route, params=query)).json()["data"]
    assert len(first["items"]) == 1 and first["totalPages"] == 2
    query["page"] = 2
    last = (await client.get(route, params=query)).json()["data"]
    assert len(last["items"]) == 1 and last["totalPages"] == 2
    assert {row["versionId"] for row in first["items"] + last["items"]} == {
        body["sourceDatasetVersionId"],
        second["id"],
    }
    wrong_scope = {**query, "sourceWorkspaceId": route.split("/")[4]}
    assert (await client.get(route, params=wrong_scope)).json()["data"]["items"] == []
    assert (await client.get(route, params={"sourceWorkspaceId": "bad-id"})).status_code == 400
