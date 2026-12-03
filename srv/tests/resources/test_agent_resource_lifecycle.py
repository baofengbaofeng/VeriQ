"""Verify conversation actions' revision, receipt, authorization.

Immutable publication results with real workspace resources and a managed compiler, and confirm the original draft
survives failure.
"""

import json
from pathlib import Path

import pytest
from execution_fixture import compile_fixture as _compile
from agent_fixture import native_agent_action
from employee_fixture import login, setup, workspace
from test_http_datasets import REF, config as http_configuration, connection as approved_connection
from test_publish import CATALOG, create

from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.agent.services.agent_resource_drafts import find_configuration
from srv.config.settings import Settings


@pytest.fixture(name="catalog_action")
async def _catalog_action(site):
    """Create a resource from the normal management interface and read the current member from the database.

    Submit the exact version for validation and publication in the same workspace.
    """
    client, db = site
    await setup(client)
    await login(client)
    workspace_id = await workspace(client)
    path = await create(client, workspace_id)
    rid = path.rsplit("/", 1)[1]
    uid = (await client.get("/api/v1/account")).json()["data"]["id"]
    settings = Settings(
        database_url=db.settings.database_url,
        environment="development",
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
    )
    return (
        client,
        db,
        workspace_id,
        path,
        uid,
        settings,
        {"type": "VALIDATE_RESOURCE", "resourceId": rid, "revision": 1},
    )


def _prepare(confirmation, choice, context=None):
    from srv.agent.services.agent_proposals_orm import lifecycle_proposal

    return lifecycle_proposal(
        confirmation.alias,
        confirmation.settings,
        confirmation.workspace,
        confirmation.employee,
        choice,
        context if context is not None else {"request": choice["resourceId"], "assets": []},
    )


def _confirm(confirmation, proposal):
    return confirmation.lifecycle(proposal)


def _progress(confirmation, locator):
    from srv.agent.services.agent_validation_queries_orm import validation_progress

    return validation_progress(
        confirmation.alias,
        confirmation.workspace,
        confirmation.employee,
        locator,
        confirmation.settings,
    )


async def test_review_queue_compile_publish_exact_resource(catalog_action):
    """After one user confirmation, the real compiler consumes the job, progress returns a managed receipt.

    The confirmation card publishes the same revision and reads the immutable version.
    """
    client, db, workspace_id, path, uid, settings, choice = catalog_action
    call = await native_agent_action(client, db, workspace_id, uid, settings)
    proposal = await call(_prepare, choice)
    from srv.execution.models import JobRow

    alias = orm_alias(db.settings)
    assert not await run_orm_transaction(alias, lambda: JobRow.objects.using(alias).exists())
    queued = await call(_confirm, proposal)
    locator = {"validationJobId": queued["validationJobId"]}
    publish = {**choice, "type": "PUBLISH_RESOURCE", **locator}
    pending = await call(_progress, locator)
    assert pending == {
        **locator,
        "resourceId": choice["resourceId"],
        "revision": 1,
        "sourceHash": proposal["sourceHash"],
        "state": "QUEUED",
    }
    assert pending == await call(_progress, {"resourceId": choice["resourceId"], "revision": 1})
    with pytest.raises(Problem) as blocked:
        await call(_prepare, publish)
    assert blocked.value.code == "VALIDATION_RECEIPT_UNAVAILABLE"
    assert await _compile(db, settings)
    progress = await call(_progress, locator)
    assert progress["state"] == "FINISHED" and progress["outcome"] == "PASSED"
    approved = await call(_prepare, publish)
    assert approved == {
        **publish,
        "sourceHash": proposal["sourceHash"],
        "validationReceiptId": progress["validationReceiptId"],
    }
    saved = await call(_confirm, approved)
    assert saved == {**approved, "versionId": saved["versionId"]}
    version = (await client.get(path + "/versions/" + saved["versionId"])).json()["data"]
    assert version["content"] == CATALOG and version["versionNo"] == 1
    from srv.resources.models import ResourceVersionRow

    versions = ResourceVersionRow.objects.using(alias)
    row = await run_orm_transaction(alias, lambda: versions.get(business_id=saved["versionId"]))
    assert (row.draft_revision, row.receipt_id) == (1, approved["validationReceiptId"])

    assert (await client.put(path + "/draft", json={"revision": 1, "content": CATALOG})).is_success
    with pytest.raises(Problem) as stale_publish:
        await call(_confirm, approved)
    assert stale_publish.value.code == "STALE_REVISION"
    assert await run_orm_transaction(
        alias, lambda: list(versions.values_list("business_id", flat=True))
    ) == [saved["versionId"]]


async def test_stale_and_failed_reviews_refuse_publication(catalog_action):
    """When the draft is edited after review or permission is revoked after queuing, publication must not proceed.

    Reading failed progress returns only definite state and outcome.
    """
    client, db, workspace_id, path, uid, settings, choice = catalog_action
    call = await native_agent_action(client, db, workspace_id, uid, settings)
    proposal = await call(_prepare, choice)
    assert (
        await client.put(path + "/draft", json={"revision": 1, "content": CATALOG})
    ).status_code == 200
    with pytest.raises(Problem) as stale:
        await call(_confirm, proposal)
    assert stale.value.code == "STALE_REVISION"
    proposal = await call(_prepare, {**choice, "revision": 2})
    queued = await call(_confirm, proposal)
    from srv.workspaces.models import MemberRow

    alias = orm_alias(db.settings)
    member = MemberRow.objects.using(alias).filter(workspace_id=workspace_id, user_id=uid)
    await run_orm_transaction(alias, lambda: member.update(role="VIEWER"), lock_installation=True)
    await _compile(db, settings)
    key = {"validationJobId": queued["validationJobId"]}
    progress = await call(_progress, key)
    assert progress["outcome"] == "ERROR" and "validationReceiptId" not in progress
    await run_orm_transaction(alias, lambda: member.update(role="OWNER"), lock_installation=True)
    with pytest.raises(Problem) as failed:
        await call(_prepare, {**choice, "type": "PUBLISH_RESOURCE", "revision": 2, **key})
    assert failed.value.code == "VALIDATION_RECEIPT_UNAVAILABLE"


async def test_connected_draft_uses_registered_binding_without_projecting_configuration(
    catalog_action,
):
    """A connection dataset saved by the editor can be validated by binding.

    Review and queries both hide request parameters, and confirmation refuses to queue if the user has
    lost connection authorization.
    """
    client, db, workspace_id, _, uid, settings, _ = catalog_action
    doc = http_configuration()
    doc["source"]["auth"] = {"kind": "NONE"}
    binding = approved_connection().model_copy(
        update={"workspace_id": workspace_id, "user_ids": [uid], "auth_kinds": ["NONE"]}
    )
    settings.dataset_connections = {REF: binding}
    path = await create(client, workspace_id, "connected", {"kind": "DATASET", "document": doc})
    rid = path.rsplit("/", 1)[1]
    choice = {"type": "VALIDATE_RESOURCE", "resourceId": rid, "revision": 1}
    call = await native_agent_action(client, db, workspace_id, uid, settings)

    def lookup(confirmation):
        context = {"assets": []}
        found = find_configuration(
            confirmation.alias, workspace_id, {"resourceId": rid}, context, set()
        )
        return found, _prepare(confirmation, choice, context)

    found, proposal = await call(lookup)
    assert found["items"][0]["revision"] == 1 and found["draft"] == {}
    assert set(proposal) == {"type", "resourceId", "revision", "sourceHash"}
    assert REF not in json.dumps([found, proposal]) and "/items" not in json.dumps(
        [found, proposal]
    )
    settings.dataset_connections = {}
    with pytest.raises(Problem) as revoked:
        await call(_confirm, proposal)
    assert revoked.value.code == "DATASET_CONNECTION_UNAVAILABLE"
    from srv.execution.models import JobRow

    alias = orm_alias(db.settings)
    assert not await run_orm_transaction(alias, lambda: JobRow.objects.using(alias).exists())


async def test_workspace_check_and_foreign_receipts(catalog_action):
    """Even when the same user owns both spaces, querying a job.

    Preparing publication must still bind the selected resource's workspace, revision, and successful receipt.
    """
    client, db, workspace_id, _, uid, settings, choice = catalog_action
    other_workspace_id = await workspace(client, "other")
    other_rid = (await create(client, other_workspace_id)).rsplit("/", 1)[1]
    call = await native_agent_action(client, db, workspace_id, uid, settings)
    other_call = await native_agent_action(client, db, other_workspace_id, uid, settings)
    proposal = await call(_prepare, choice)
    queued = await call(_confirm, proposal)
    locator = {"validationJobId": queued["validationJobId"]}
    with pytest.raises(Problem) as wrong_job:
        await other_call(_progress, locator)
    assert wrong_job.value.code == "JOB_NOT_FOUND"
    with pytest.raises(Problem) as wrong_resource:
        await other_call(_prepare, choice)
    assert wrong_resource.value.code == "RESOURCE_NOT_FOUND"
    with pytest.raises(Problem) as wrong_publish:
        await other_call(
            _prepare, {**choice, "type": "PUBLISH_RESOURCE", "resourceId": other_rid, **locator}
        )
    assert wrong_publish.value.code == "JOB_NOT_FOUND"


async def test_native_fixture_revision_available_without_endpoint_projection(catalog_action):
    """After the user saves a fixture in the dedicated form.

    The conversation catalog exposes only its revision to prepare validation; the fixture address and full request are
    not passed to the model.
    """
    client, db, workspace_id, _, uid, settings, _ = catalog_action
    examples = json.loads(
        Path("packages/contracts/fixtures/compatibility.json").read_text(encoding="utf-8")
    )
    fixture = next(row["value"] for row in examples if row["name"] == "asset-FIXTURE")
    path = await create(client, workspace_id, "native-fixture", fixture)
    rid = path.rsplit("/", 1)[1]
    call = await native_agent_action(client, db, workspace_id, uid, settings)

    def lookup(confirmation):
        context = {"assets": []}
        result = find_configuration(
            confirmation.alias, workspace_id, {"resourceId": rid}, context, set()
        )
        assert result == {
            "items": [
                {
                    "resourceId": rid,
                    "kind": "FIXTURE",
                    "key": "native-fixture",
                    "name": "native-fixture",
                    "revision": 1,
                }
            ]
        }
        selected = {"type": "VALIDATE_RESOURCE", "resourceId": rid, "revision": 1}
        assert set(_prepare(confirmation, selected, context)) == {
            "type",
            "resourceId",
            "revision",
            "sourceHash",
        }

    await call(lookup)
