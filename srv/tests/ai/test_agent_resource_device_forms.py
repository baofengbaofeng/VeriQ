"""Verify private form origin on real resource and device management endpoints.

Only business changes that succeed in submission can count as receipts in the current employee's conversation.
"""

import json
from pathlib import Path

import pytest
from emulator import emulator
from execution_fixture import compile_fixture
from employee_fixture import login, setup
from test_conversational_agent import conversation, submit
from test_http_datasets import REF, config as http_configuration, connection as approved_connection
from test_publish import CATALOG
from employee_fixture import client as member_client, new_member, workspace

from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.config.settings import Settings
from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER


def _example(name):
    """Take an existing ordinary editor example from the fixture catalog of the public contract.

    The resource kind and input value are independently fixed before sending the domain request.
    """
    catalog = Path("packages/contracts/fixtures/compatibility.json")
    return next(
        item["value"]
        for item in json.loads(catalog.read_text(encoding="utf-8"))
        if item["name"] == name
    )


async def _form(client, turns, provider, capability):
    """Deliver a form card for the target capability in the real employee conversation.

    Use the provider protocol and the persisted turn identifier as the private origin for subsequent domain
    operations.
    """
    provider.output = {
        "reply": "Review the workspace form.",
        "workspaceForm": {"capability": capability},
    }
    return (await submit(client, turns, f"Open {capability} form for review"))["id"]


async def _receipts(db, turn):
    """Read the transaction result directly by the persisted employee turn.

    Check the target, action, and revision saved in the database rather than relying on page rendering.
    """
    from srv.agent.models import FormReceiptRow

    alias = orm_alias(db.settings)

    def collect():
        rows = (
            FormReceiptRow.objects.using(alias)
            .filter(turn_id=turn)
            .order_by("created_at", "business_id")
        )
        return [
            (row.action, row.target_id, row.revision if row.has_revision else None) for row in rows
        ]

    return await run_orm_transaction(alias, collect)


async def test_fixture_form_records_writes_with_committed_revision(site):
    """Form creation and saving record only actual draft revisions.

    An invalidated old save and an unrelated catalog produce no receipts, and replay of the same validation
    job stays unique.
    """
    client, db = site
    await setup(client)
    await login(client)
    wid = await workspace(client)
    base = f"/api/v1/workspaces/{wid}/resources"
    fixture = _example("asset-FIXTURE")
    async with emulator() as model:
        turns, _, _ = await conversation(client, wid, model)
        turn = await _form(client, turns, model, "FIXTURE")
    headers = {FORM_ORIGIN_HEADER: turn}
    response = await client.post(
        base,
        json={"kind": "FIXTURE", "key": "form", "name": "Form", "content": fixture},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    rid = response.json()["data"]["id"]
    path = base + "/" + rid
    assert await _receipts(db, turn) == [("resource.created", rid, 1)]
    unrelated = await client.post(
        base,
        json={"kind": "ELEMENT_CATALOG", "key": "catalog", "name": "Catalog", "content": CATALOG},
        headers=headers,
    )
    assert unrelated.status_code == 201
    write = {"revision": 1, "content": fixture}
    assert (await client.put(path + "/draft", json=write, headers=headers)).is_success
    assert (await client.put(path + "/draft", json=write, headers=headers)).status_code == 409
    preview = (await client.get(path + "/validation-preview")).json()["data"]
    request = {"revision": 2, "sourceHash": preview["sourceHash"]}
    assert (await client.post(path + "/validate", json=request, headers=headers)).status_code == 202
    assert (await client.post(path + "/validate", json=request, headers=headers)).status_code == 202
    assert await _receipts(db, turn) == [
        ("resource.created", rid, 1),
        ("resource.draft_updated", rid, 2),
        ("resource.validation_queued", rid, 2),
    ]

    # On a restored historical installation the draft count may exceed 32 bits; real new saves and
    # conversation receipts must preserve the same exact revision.
    high = 2**32 + 15
    from srv.resources.models import ResourceDraftRow

    alias = orm_alias(db.settings)
    assert (
        await run_orm_transaction(
            alias,
            lambda: (
                ResourceDraftRow.objects.using(alias).filter(resource_id=rid).update(revision=high)
            ),
            lock_installation=True,
        )
        == 1
    )
    saved = await client.put(
        path + "/draft", json={"revision": high, "content": fixture}, headers=headers
    )
    assert saved.is_success, saved.text
    assert saved.json()["data"]["revision"] == high + 1
    assert (await _receipts(db, turn))[-1] == ("resource.draft_updated", rid, high + 1)


async def test_device_form_mismatch_rolls_back_and_delivery_has_distinct_card(site):
    """Device authorization and credential delivery must come from their respective capability cards.

    A wrong card leaves no approval or sharing change, and correct receipts contain only the real device
    identity.
    """
    client, db = site
    await setup(client)
    await login(client)
    wid = await workspace(client)
    async with emulator() as model:
        turns, _, _ = await conversation(client, wid, model)
        access = await _form(client, turns, model, "DEVICE_ACCESS")
        delivery = await _form(client, turns, model, "DEVICE_CREDENTIAL_DELIVERY")
    enrollment = await client.post(
        "/api/v1/runtime/enrollments",
        json={
            "name": "Device",
            "location": "CONNECTED_LOCAL",
            "capabilities": {
                "engineVersion": "0.1.0",
                "os": "linux",
                "arch": "x64",
                "browsers": ["chromium"],
            },
        },
    )
    assert enrollment.status_code == 201
    item = enrollment.json()["data"]
    approve = f"/api/v1/runtime/enrollments/{item['id']}/approve"
    body = {
        "userCode": item["userCode"],
        "workspaceId": wid,
        "private": False,
        "sharedWithUserIds": [],
    }
    wrong = await client.post(approve, json=body, headers={FORM_ORIGIN_HEADER: delivery})
    assert wrong.status_code == 404
    approved = await client.post(approve, json=body, headers={FORM_ORIGIN_HEADER: access})
    assert approved.is_success, approved.text
    rid = approved.json()["data"]["id"]
    base = f"/api/v1/workspaces/{wid}/runtimes/{rid}"
    assert (
        await client.put(
            base + "/trust",
            json={"trustStatus": "MANAGED", "allowCredentialDelivery": False},
            headers={FORM_ORIGIN_HEADER: access},
        )
    ).is_success
    assert (
        await client.put(
            base + "/credential-delivery",
            json={"allowCredentialDelivery": True},
            headers={FORM_ORIGIN_HEADER: access},
        )
    ).status_code == 404
    assert (await client.get(base)).json()["data"]["allowCredentialDelivery"] is False
    assert (
        await client.put(
            base + "/credential-delivery",
            json={"allowCredentialDelivery": True},
            headers={FORM_ORIGIN_HEADER: delivery},
        )
    ).is_success
    unchanged = await client.put(
        base + "/credential-delivery",
        json={"allowCredentialDelivery": True},
        headers={FORM_ORIGIN_HEADER: delivery},
    )
    assert unchanged.is_success
    assert (
        await client.put(
            base + "/grants",
            json={"workspaceId": wid, "userIds": [], "sharedWithWorkspace": False},
            headers={FORM_ORIGIN_HEADER: access},
        )
    ).is_success
    assert (
        await client.post(base + "/revoke", json={}, headers={FORM_ORIGIN_HEADER: access})
    ).is_success
    assert (
        await client.post(base + "/revoke", json={}, headers={FORM_ORIGIN_HEADER: access})
    ).is_success
    assert await _receipts(db, access) == [
        ("runtime.enrolled", rid, None),
        ("runtime.trust_changed", rid, None),
        ("runtime.grants_changed", rid, None),
        ("runtime.revoked", rid, None),
    ]
    assert await _receipts(db, delivery) == [("runtime.credential_delivery_changed", rid, None)]


@pytest.fixture(name="dataset_deployment")
def _deployment():
    """Use the dataset deployment registry exclusive to the current test site.

    Authorize only this controlled read configuration after real users and workspaces are created.
    """
    return {}


async def test_http_dataset_form_records_real_publication_and_copy(dataset_deployment, site):
    """Obtain the publication receipt of a connected dataset through the formal managed compiler.

    Repeated publication appends no record, and cross-resource copies record only the target draft identifier.
    """
    client, db = site
    await setup(client)
    await login(client)
    wid = await workspace(client)
    uid = (await client.get("/api/v1/account")).json()["data"]["id"]
    doc = http_configuration()
    doc["source"]["auth"] = {"kind": "NONE"}
    dataset_deployment[REF] = approved_connection().model_copy(
        update={"workspace_id": wid, "user_ids": [uid], "auth_kinds": ["NONE"]}
    )
    async with emulator() as model:
        turns, _, _ = await conversation(client, wid, model)
        turn = await _form(client, turns, model, "HTTP_DATASET")
    headers = {FORM_ORIGIN_HEADER: turn}
    base = f"/api/v1/workspaces/{wid}/resources"
    created = await client.post(
        base,
        json={
            "kind": "DATASET",
            "key": "original",
            "name": "Original",
            "content": {"kind": "DATASET", "document": doc},
        },
        headers=headers,
    )
    assert created.status_code == 201, created.text
    rid = created.json()["data"]["id"]
    path = base + "/" + rid
    preview = (await client.get(path + "/validation-preview")).json()["data"]
    job = await client.post(
        path + "/validate",
        json={"revision": 1, "sourceHash": preview["sourceHash"]},
        headers=headers,
    )
    assert job.status_code == 202
    settings = Settings(
        database_url=db.settings.database_url,
        environment="development",
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        dataset_connections=dataset_deployment,
    )
    assert await compile_fixture(db, settings)
    jid = job.json()["data"]["id"]
    proof = await client.get(f"/api/v1/workspaces/{wid}/jobs/{jid}/validation-receipt")
    assert proof.is_success, proof.text
    request = {"revision": 1, "validationReceiptId": proof.json()["data"]["id"]}
    version = await client.post(path + "/publish", json=request, headers=headers)
    assert version.status_code == 201, version.text
    assert (await client.post(path + "/publish", json=request, headers=headers)).json()[
        "data"
    ] == version.json()["data"]
    copied = await client.post(
        base + "/dataset-copies",
        json={
            "sourceWorkspaceId": wid,
            "sourceDatasetVersionId": version.json()["data"]["id"],
            "key": "copy",
            "name": "Copy",
        },
        headers=headers,
    )
    assert copied.status_code == 201, copied.text
    cid = copied.json()["data"]["id"]
    assert (
        await client.patch(base + "/" + cid, json={"name": "Renamed"}, headers=headers)
    ).is_success
    assert (
        await client.patch(base + "/" + cid, json={"name": "Renamed"}, headers=headers)
    ).is_success
    static = _example("asset-DATASET")
    for revision in (1, 2):
        converted = await client.put(
            base + "/" + cid + "/draft",
            json={"revision": revision, "content": static},
            headers=headers,
        )
        assert converted.is_success, converted.text
    assert await _receipts(db, turn) == [
        ("resource.created", rid, 1),
        ("resource.validation_queued", rid, 1),
        ("resource.published", rid, 1),
        ("dataset.copied", cid, 1),
        ("resource.updated", cid, 1),
        ("resource.draft_updated", cid, 2),
    ]


async def test_environment_form_uses_actual_resource_kind_and_private_owner(site):
    """The same environment write must match the environment card and the current user.

    Even if another form comes from the same conversation, a wrong origin cannot submit the resource or its
    receipt.
    """
    client, db = site
    await setup(client)
    await login(client)
    wid = await workspace(client)
    async with emulator() as model:
        turns, _, _ = await conversation(client, wid, model)
        environment = await _form(client, turns, model, "ENVIRONMENT")
        incorrect = await _form(client, turns, model, "FIXTURE")
    document = _example("asset-ENVIRONMENT")
    url = f"/api/v1/workspaces/{wid}/resources"
    body = {"kind": "ENVIRONMENT", "key": "qa-env", "name": "Environment", "content": document}
    await new_member(client, wid, "other-admin@example.com", "ADMIN")
    async with member_client(client, "other-admin@example.com") as other:
        unauthorized = await other.post(url, json=body, headers={FORM_ORIGIN_HEADER: environment})
    assert unauthorized.status_code == 404 and unauthorized.json()["code"] == "AGENT_FORM_NOT_FOUND"
    assert await _receipts(db, environment) == []
    wrong = await client.post(url, json=body, headers={FORM_ORIGIN_HEADER: incorrect})
    assert wrong.status_code == 404 and wrong.json()["code"] == "AGENT_FORM_NOT_FOUND"
    assert await _receipts(db, incorrect) == []
    created = await client.post(url, json=body, headers={FORM_ORIGIN_HEADER: environment})
    assert created.status_code == 201, created.text
    assert await _receipts(db, environment) == [
        ("resource.created", created.json()["data"]["id"], 1)
    ]
