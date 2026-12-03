"""Real MySQL integration verifies that switching engine configuration changes only new validations' snapshots.

Capability requirements; an old preview submission must conflict, and the old Job's source bytes stay unchanged; an
unapproved release is still rejected by the existing ApprovedEngines boundary.

Reuse the existing authentication and isolated-database fixtures without creating a second resource service. A
validation job may wait for the Runtime, and a queued job is not treated as a successful receipt.
"""

import json

import pytest

import httpx

from control_fixture import bind_loopback_sockets, listen_control
from employee_fixture import login, setup, workspace
from test_publish import create, queue
from srv.execution.models import JobRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.artifact_orm import read_native_artifact
from srv.resources.models import ResourceVersionRow
from srv.core.problem import Problem
from srv.execution.services.engines import ApprovedEngines
from srv.config.settings import Settings


async def test_engine_switch_conflicts_stale_preview_and_keeps_old_job(site) -> None:
    """After creating an asset through real HTTP, select the old.

    New engines respectively in the same authorized service, checking that the old preview's sourceHash is rejected and
    the queued Job's persisted snapshot stays unchanged, ensuring a configuration switch cannot rewrite historical
    compilation input.

    The installation row lock follows the resource-write transaction protocol. Compare the raw Artifact bytes read back,
    not only the in-memory DTO.
    """

    client, database = site
    await setup(client)
    await login(client)
    ws = await workspace(client, "engine-selection")
    path = await create(client, ws)
    preview, queued = await queue(client, path)
    alias = orm_alias(database.settings)

    def load_frozen_snapshot():
        job = JobRow.objects.using(alias).get(workspace_id=ws, business_id=queued["id"])
        return bytes(read_native_artifact(alias, ws, job.snapshot_hash).content)

    frozen = await run_orm_transaction(alias, load_frozen_snapshot)
    sockets = bind_loopback_sockets()
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    settings = database.settings.model_copy(
        update={"public_url": origin, "validation_engine_version": "1.0.0"}
    )
    async with listen_control(settings, database, sockets):
        async with httpx.AsyncClient(
            base_url=origin, headers={"Origin": origin}, trust_env=False
        ) as current:
            state = await current.get("/api/v1/setup")
            current.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
            assert (await login(current)).status_code == 200
            response = await current.get(path + "/validation-preview")
            assert response.is_success, response.text
            selected = response.json()["data"]
            assert selected["engineVersion"] == "1.0.0"
            assert selected["sourceHash"] != preview["sourceHash"]
            stale = await current.post(
                path + "/validate",
                json={
                    "revision": preview["revision"],
                    "sourceHash": preview["sourceHash"],
                },
            )
            assert (stale.status_code, stale.json()["code"]) == (409, "STALE_SOURCE_HASH")
    assert await run_orm_transaction(alias, load_frozen_snapshot) == frozen
    assert json.loads(frozen)["engineVersion"] == "0.1.0"


def test_unknown_engine_cannot_become_approved_by_selection(tmp_path) -> None:
    """Selecting a syntactically valid but unapproved version in configuration cannot grant release authority.

    The ApprovedEngines query required for formal publishing still returns ENGINE_NOT_APPROVED. This rejection does not
    restrict the original unverified DSL debugging flow.

    An empty approval list means the operator has not promoted any candidate. Settings accepting a selected value and
    the approval query rejecting it are different responsibility boundaries.
    """
    path = tmp_path / "approved.json"
    path.write_text('{"schemaVersion":"1.0","engines":[]}')
    settings = Settings(
        database_url="mysql://unused:unused@localhost/veriq_unused",
        public_url="https://veriq.example",
        master_key="a" * 64,
        signing_key="b" * 64,
        validation_engine_version="9.0.0",
        approved_engine_inventory_path=str(path),
    )
    with pytest.raises(Problem) as rejected:
        ApprovedEngines(settings).require(settings.validation_engine_version)
    assert rejected.value.code == "ENGINE_NOT_APPROVED"


async def test_selected_engine_publishes_through_http_with_matching_receipt(site) -> None:
    """Publishing a non-default engine must follow the same HTTP application's configuration.

    Bind the current successful validation receipt exactly; this reuses the existing publish-service fixture to test
    configuration propagation, while real producer compilation and browser execution are proven separately by full
    desktop acceptance.

    The old test checked only that the new engine cannot overwrite a published revision, but a wrong default-engine
    fallback could produce the same 409. This case creates a brand-new resource and requires 201, so omitting engine
    configuration fails deterministically. The publish result must retain the receipt's source digest and the explicit
    1.0.0 version.
    """
    from test_publish import completed

    client, database = site
    await setup(client)
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    settings = Settings(
        database_url=database.settings.database_url,
        public_url=origin,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        validation_engine_version="1.0.0",
    )
    async with listen_control(settings, database, sockets):
        async with httpx.AsyncClient(
            base_url=origin, headers={"Origin": origin}, trust_env=False
        ) as current:
            state = await current.get("/api/v1/setup")
            current.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
            assert (await login(current)).status_code == 200
            workspace_id = await workspace(current, "selected-engine-publish")
            path = await create(current, workspace_id)
            preview, job = await queue(current, path)
            assert preview["engineVersion"] == "1.0.0"
            receipt_id, snapshot = await completed(database, job["id"])
            receipt = (
                await current.get(
                    f"/api/v1/workspaces/{workspace_id}/jobs/{job['id']}/validation-receipt"
                )
            ).json()["data"]
            assert receipt["engineVersion"] == "1.0.0"
            response = await current.post(
                path + "/publish",
                json={"revision": preview["revision"], "validationReceiptId": receipt_id},
            )
            assert response.status_code == 201, response.text
            published = response.json()["data"]
            alias = orm_alias(database.settings)
            persisted = await run_orm_transaction(
                alias,
                lambda: ResourceVersionRow.objects.using(alias).get(business_id=published["id"]),
            )
            assert persisted.engine_version == receipt["engineVersion"] == "1.0.0"
            assert persisted.receipt_id == receipt_id
            assert persisted.source_hash == receipt["sourceHash"] == snapshot["sourceHash"]
            assert persisted.workspace_id == workspace_id
            assert persisted.business_id == snapshot["validationTarget"]["versionId"]
