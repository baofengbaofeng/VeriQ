import asyncio
import copy
import json
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from django.db import IntegrityError
from employee_fixture import client, login, new_member, setup, workspace
from srv.core.contracts import canonical_bytes, asset_source_hash
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.core.validation import validate_api

CATALOG = {
    "kind": "ELEMENT_CATALOG",
    "document": {
        "schemaVersion": "1.0",
        "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
    },
}


async def create(c, ws, key="catalog", content=None):
    content = content or CATALOG
    r = await c.post(
        f"/api/v1/workspaces/{ws}/resources",
        json={"kind": content["kind"], "key": key, "name": key, "content": content},
    )
    assert r.status_code == 201, r.text
    return f"/api/v1/workspaces/{ws}/resources/{r.json()['data']['id']}"


async def queue(c, path):
    preview = await c.get(path + "/validation-preview")
    assert preview.status_code == 200, preview.text
    p = preview.json()["data"]
    r = await c.post(
        path + "/validate", json={"revision": p["revision"], "sourceHash": p["sourceHash"]}
    )
    assert r.status_code == 202, r.text
    return p, r.json()["data"]


def test_resource_create_accepts_client_draft_id():
    data = {
        "kind": "ELEMENT_CATALOG",
        "key": "recorded",
        "name": "Recorded",
        "content": CATALOG,
        "clientDraftId": str(uuid4()),
    }
    assert not validate_api("ResourceCreate", data)


async def test_recorded_draft_create_retry_and_revision_conflict(site):
    """Create a draft through production HTTP and real MySQL.

    Verify that request replay and concurrent writes are both constrained by the current draft revision.
    """

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    route = f"/api/v1/workspaces/{ws}/resources"
    data = {
        "kind": "ELEMENT_CATALOG",
        "key": "recorded",
        "name": "Recorded",
        "content": CATALOG,
        "clientDraftId": str(uuid4()),
    }
    invalid = await c.post(route, json={**data, "name": " \t "})
    assert invalid.status_code == 400 and invalid.json()["code"] == "INVALID_REQUEST"
    first = await c.post(route, json=data)
    assert first.status_code == 201, first.text
    resource_id = first.json()["data"]["id"]
    invalid = await c.patch(f"{route}/{resource_id}", json={"name": " \t "})
    assert invalid.status_code == 400 and invalid.json()["code"] == "INVALID_REQUEST"
    assert (await c.get(f"{route}/{resource_id}")).json()["data"]["name"] == data["name"]
    draft_path = f"{route}/{resource_id}/draft"
    changed = copy.deepcopy(CATALOG)
    changed["document"]["elements"][0]["key"] = "other"
    update = await c.put(draft_path, json={"revision": 1, "content": changed})
    assert update.status_code == 200, update.text
    replay = await c.post(route, json=data)
    assert replay.status_code == 201, replay.text
    assert replay.json()["data"]["id"] == resource_id
    conflict = await c.post(route, json={**data, "name": "Different"})
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    stale = await c.put(draft_path, json={"revision": 1, "content": CATALOG})
    assert stale.status_code == 409, stale.text
    final = (await c.get(draft_path)).json()["data"]
    assert final["revision"] == 2 and final["content"] == changed


@pytest.mark.parametrize(
    ("code", "retryable"),
    [
        ("SERVER_COMPILER_INSTALL_FAILED", True),
        ("REQUESTER_REVOKED", True),
        ("UNBOUND_VARIABLE", False),
    ],
)
async def test_validate_retries_only_operational_server_compiler_failure(site, code, retryable):
    """An installation failure on the original revision can be revalidated while retaining failure history.

    A source semantic error continues to reuse the original job, avoiding duplicate consumption of
    compilation resources.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c, "retry")
    path = await create(c, ws)
    preview, original = await queue(c, path)
    alias = orm_alias(db.settings)

    def mark_failed():
        from srv.execution.models import JobRow

        assert (
            JobRow.objects.using(alias)
            .filter(business_id=original["id"])
            .update(
                state="FINISHED",
                outcome_value="ERROR",
                has_outcome=True,
                server_compilation_id_value=str(uuid4()),
                has_server_compilation_id=True,
                server_compile_result={"errorCode": code},
            )
            == 1
        )

    await run_orm_transaction(alias, mark_failed, lock_installation=True)
    result = await c.post(
        path + "/validate",
        json={"revision": preview["revision"], "sourceHash": preview["sourceHash"]},
    )
    assert result.is_success, result.text
    current = result.json()["data"]
    validate_api("JobDTO", current)
    assert (current["id"] != original["id"]) is retryable
    assert current["state"] == ("QUEUED" if retryable else "FINISHED")
    assert (await queue(c, path))[1] == current

    def check_failure():
        from srv.execution.models import JobRow

        failed = JobRow.objects.using(alias).get(business_id=original["id"])
        assert failed.state == "FINISHED"
        assert failed.outcome == "ERROR"
        assert failed.server_compile_result == {"errorCode": code}

    await run_orm_transaction(alias, check_failure)


async def completed(db, job_id, *, connected=False, source_paths=()):
    """Save synthetic compilation bytes, a device attempt.

    An exact receipt for a validation job already queued through real HTTP; publishing is still rechecked by the
    production entry point.
    """
    alias = orm_alias(db.settings)

    def complete():
        from srv.devices.models import RuntimeBindingRow, RuntimeRow
        from srv.execution.models import AttemptRow, JobRow
        from srv.persistence.optional_values import ABSENT_TIME
        from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
        from srv.resources.models import ValidationReceiptRow

        job = JobRow.objects.using(alias).get(business_id=job_id)
        actor, workspace_id = job.created_by, job.workspace_id
        assert job.initiator_user_id
        source = read_native_artifact(alias, workspace_id, job.snapshot_hash)
        snapshot = json.loads(source.content)
        assert asset_source_hash(snapshot) == snapshot["sourceHash"]
        target = snapshot["validationTarget"]
        body = b"// T04 test fixture: retained compilation bytes\nexport {};\n"
        digest = store_native_artifact(alias, workspace_id, body, actor, "text/typescript")
        bundle = {
            "schemaVersion": "1.0",
            "sourceHash": snapshot["sourceHash"],
            "engineVersion": snapshot["engineVersion"],
            "compilerVersion": "0.1.0",
            "runnerSdkVersion": "0.1.0",
            "entrypoints": [
                {"caseVersionId": version, "path": "entry.ts"}
                for version in snapshot["entryCaseVersionIds"]
            ],
            "files": [{"path": "entry.ts", "sha256": digest, "sizeBytes": len(body)}],
            "dependencies": [
                {"name": "@veriq/runner-sdk", "version": "0.1.0", "integrity": "sha256-" + digest}
            ],
        }
        bundle["files"].extend(
            {"path": path, "sha256": digest, "sizeBytes": len(body)} for path in source_paths
        )
        if any(asset["kind"] == "DATASET" for asset in snapshot["assets"]):
            retained = (
                {key: value for key, value in snapshot.items() if key != "validationTarget"}
                if snapshot["entryCaseVersionIds"]
                else snapshot
            )
            if connected:
                from srv.resources.datasets.services.connected_datasets import project_source

                retained = project_source(retained)
            else:
                # Inline mode reuses the same frozen-snapshot digest; connected capability is only for tests that
                # explicitly build a compilation proof for connected datasets.
                manifest = json.loads(
                    read_native_artifact(alias, workspace_id, job.manifest_hash).content
                )
                manifest["snapshotSha256"] = job.snapshot_hash
                job.manifest_hash = store_native_artifact(
                    alias, workspace_id, canonical_bytes(manifest), actor
                )
                job.required_capabilities = {
                    key: value
                    for key, value in job.required_capabilities.items()
                    if key != "connectedDatasets"
                }
            source_bytes = canonical_bytes(retained)
            source_digest = store_native_artifact(alias, workspace_id, source_bytes, actor)
            bundle["files"].append(
                {
                    "path": "source/asset-snapshot.json",
                    "sha256": source_digest,
                    "sizeBytes": len(source_bytes),
                }
            )
        if not snapshot["entryCaseVersionIds"]:
            bundle["validationOnly"] = True
        digest = store_native_artifact(alias, workspace_id, canonical_bytes(bundle), actor)
        runtime_id, attempt_id = str(uuid4()), str(uuid4())
        observed = database_utc(alias)
        RuntimeRow.objects.using(alias).create(
            business_id=runtime_id,
            owner_user_id=job.initiator_user_id,
            has_owner_user_id=True,
            owner_service_account_id="",
            has_owner_service_account_id=False,
            name="T04 provenance fixture",
            location="CONNECTED_LOCAL",
            trust_status="MANAGED",
            capabilities={
                "engineVersion": "0.1.0",
                "os": "linux",
                "arch": "x64",
                "browsers": ["chromium"],
            },
            created_at=observed,
            created_by=actor,
            updated_by=actor,
        )
        RuntimeBindingRow.objects.using(alias).create(
            runtime_id=runtime_id,
            workspace_id=workspace_id,
            active=True,
            shared_with_workspace=False,
            allow_credential_delivery=False,
            created_by=actor,
            updated_by=actor,
        )
        AttemptRow.objects.using(alias).create(
            business_id=attempt_id,
            workspace_id=workspace_id,
            job_id=job.business_id,
            runtime_id=runtime_id,
            attempt_no=1,
            snapshot_hash=job.snapshot_hash,
            manifest_hash=job.manifest_hash,
            lease_token_hash="0" * 64,
            fencing_token=1,
            lease_expires_at=observed,
            phase="FINISHED",
            outcome_value="PASSED",
            has_outcome=True,
            capacity_state="RELEASED",
            facts={},
            last_sequence=0,
            created_at=observed,
            created_by=actor,
            updated_by=actor,
            activated_at_value=ABSENT_TIME,
            has_activated_at=False,
            finished_at_value=ABSENT_TIME,
            has_finished_at=False,
        )
        job.state, job.active_attempt_id_value, job.has_active_attempt_id, job.fence = (
            "FINISHED",
            attempt_id,
            True,
            1,
        )
        job.save(
            using=alias,
            update_fields=[
                "state",
                "active_attempt_id_value",
                "has_active_attempt_id",
                "fence",
                "manifest_hash",
                "required_capabilities",
            ],
        )
        receipt = ValidationReceiptRow.objects.using(alias).create(
            business_id=str(uuid4()),
            workspace_id=workspace_id,
            resource_id=target["resourceId"],
            job_id=job.business_id,
            runtime_id_value=runtime_id,
            has_runtime_id=True,
            attempt_id_value=attempt_id,
            has_attempt_id=True,
            server_compilation_id_value="",
            has_server_compilation_id=False,
            compiler_trust="MANAGED",
            revision=target["revision"],
            source_hash=snapshot["sourceHash"],
            engine_version=snapshot["engineVersion"],
            compiled_bundle_sha256=digest,
            validated_at=observed,
            created_by=actor,
            updated_by=actor,
        )
        return receipt.business_id, snapshot

    return await run_orm_transaction(alias, complete, lock_installation=True)


async def publish(c, db, path):
    preview, job = await queue(c, path)
    receipt, snapshot = await completed(db, job["id"])
    r = await c.post(
        path + "/publish", json={"revision": preview["revision"], "validationReceiptId": receipt}
    )
    assert r.status_code == 201, r.text
    assert r.json()["data"]["id"] == preview["candidateVersionId"]
    return r.json()["data"], receipt, snapshot


async def published(c, db, ws, key, kind, document):
    path = await create(c, ws, key, {"kind": kind, "document": document})
    version, _, _ = await publish(c, db, path)
    return version["id"]


async def test_assertion_catalog_uses_canonical_kind_and_keeps_frozen_receipt(site):
    from srv.operations.models import AuditRow
    from srv.resources.models import ResourceRow

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    route = f"/api/v1/workspaces/{ws}/resources"
    content = {
        "kind": "ASSERTION",
        "document": {
            "schemaVersion": "1.0",
            "assertions": [
                {
                    "id": "title",
                    "type": "ui",
                    "operator": "visible",
                    "target": "save",
                    "expected": True,
                    "expectedSource": "Acceptance criteria",
                    "severity": "BLOCK",
                }
            ],
        },
    }
    alias = orm_alias(db.settings)
    legacy = {**content, "kind": "ASSERTION_TEMPLATE"}
    for kind, document in (
        ("ASSERTION_TEMPLATE", legacy),
        ("ASSERTION", legacy),
        ("CASE", content),
    ):
        rejected = await c.post(
            route, json={"kind": kind, "content": document, "key": "bad", "name": "bad"}
        )
        assert not rejected.is_success, rejected.text
    assert (await c.get(route, params={"kind": "ASSERTION_TEMPLATE"})).status_code == 400
    assert not await ResourceRow.objects.using(alias).filter(workspace_id=ws).aexists()
    assert (
        not await AuditRow.objects.using(alias)
        .filter(workspace_id=ws, action="resource.created")
        .aexists()
    )

    path = await create(c, ws, "assertion", content)
    response = await c.get(route, params={"kind": "ASSERTION"})
    assert response.status_code == 200, response.text
    assert [row["kind"] for row in response.json()["data"]["items"]] == ["ASSERTION"]
    version, receipt, snapshot = await publish(c, db, path)
    assert version["content"]["kind"] == "ASSERTION"
    assert snapshot["assets"][0]["kind"] == "ASSERTION_TEMPLATE"
    replay = await c.post(path + "/publish", json={"revision": 1, "validationReceiptId": receipt})
    assert replay.status_code == 201, replay.text
    assert replay.json()["data"] == version


async def test_draft_revision_is_atomic_and_validation_is_pending(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await create(c, ws)
    draft = (await c.get(path + "/draft")).json()["data"]
    assert draft["revision"] == 1
    assert draft["documentHash"] == sha256(canonical_bytes(CATALOG)).hexdigest()
    responses = await asyncio.gather(
        *[c.put(path + "/draft", json={"revision": 1, "content": CATALOG}) for _ in range(2)]
    )
    assert sorted(r.status_code for r in responses) == [200, 409]
    p, job = await queue(c, path)
    assert job["state"] == "QUEUED"
    assert (await queue(c, path))[1]["id"] == job["id"]
    assert (
        await c.post(path + "/validate", json={"revision": 2, "sourceHash": "0" * 64})
    ).status_code == 409
    assert (
        await c.post(path + "/publish", json={"revision": 2, "validationReceiptId": str(uuid4())})
    ).status_code == 409
    assert (
        await c.get(f"/api/v1/workspaces/{ws}/jobs/{job['id']}/validation-receipt")
    ).status_code == 409
    alias = orm_alias(db.settings)

    def check_pending():
        from srv.execution.models import JobRow
        from srv.reports.artifact_orm import read_native_artifact
        from srv.resources.models import ValidationReceiptRow

        assert not ValidationReceiptRow.objects.using(alias).exists()
        persisted = JobRow.objects.using(alias).get(business_id=job["id"])
        snapshot = json.loads(read_native_artifact(alias, ws, persisted.snapshot_hash).content)
        assert snapshot["entryCaseVersionIds"] == []
        assert len(snapshot["assets"]) == 1 and snapshot["assets"][0]["kind"] == "ELEMENT_CATALOG"

    await run_orm_transaction(alias, check_pending)


async def test_immutable_publication_and_stale_receipts(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await create(c, ws)
    version, receipt, snapshot = await publish(c, db, path)
    retry = await c.post(path + "/publish", json={"revision": 1, "validationReceiptId": receipt})
    assert retry.status_code == 201 and retry.json()["data"] == version
    adopted = copy.deepcopy(snapshot)
    adopted.pop("validationTarget")
    assert asset_source_hash(adopted) == snapshot["sourceHash"]
    changed = copy.deepcopy(CATALOG)
    changed["document"]["elements"][0]["key"] = "changed"
    assert (
        await c.put(path + "/draft", json={"revision": 1, "content": changed})
    ).status_code == 200
    assert (
        await c.post(path + "/publish", json={"revision": 2, "validationReceiptId": receipt})
    ).status_code == 409
    assert (await c.get(path + "/versions/" + version["id"])).json()["data"]["content"] == CATALOG
    second, _, _ = await publish(c, db, path)
    assert second["versionNo"] == 2 and second["id"] != version["id"]
    assert (await c.patch(path, json={"name": "Archived", "archived": True})).status_code == 200
    assert (
        await c.put(path + "/draft", json={"revision": 2, "content": CATALOG})
    ).status_code == 409
    response = await c.post(
        f"/api/v1/workspaces/{ws}/resources",
        json={"kind": "ELEMENT_CATALOG", "key": "catalog", "name": "Again", "content": CATALOG},
    )
    assert response.status_code == 409


async def test_references_impact_and_workspace_isolation(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    ws2 = await workspace(c, "other")
    path = await create(c, ws)
    version, _, _ = await publish(c, db, path)
    case = {
        "kind": "CASE",
        "document": {
            "schemaVersion": "1.0",
            "caseKey": "read",
            "title": "Read",
            "kind": "READ",
            "roleKey": "user",
            "catalogVersionId": version["id"],
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    }
    casepath = await create(c, ws, "read", case)
    v, _, snap = await publish(c, db, casepath)
    assert snap["entryCaseVersionIds"] == [v["id"]] and len(snap["assets"]) == 2
    archived_case = copy.deepcopy(case)
    archived_case["document"]["caseKey"] = "read-archived"
    archived_path = await create(c, ws, "read-archived", archived_case)
    archived, _, _ = await publish(c, db, archived_path)
    assert (
        await c.patch(archived_path, json={"name": "read-archived", "archived": True})
    ).is_success
    dependents = path + "/dependents"
    first = (await c.get(dependents, params={"page": 1, "size": 1})).json()["data"]
    second = (await c.get(dependents, params={"page": 2, "size": 1})).json()["data"]
    assert first["total"] == second["total"] == 2
    assert first["items"][0]["id"] == archived["resourceId"]
    assert second["items"][0]["id"] == v["resourceId"]
    filters = {"kinds": "FLOW,CASE", "status": "ARCHIVED", "q": "read", "size": 1}
    matching = (await c.get(dependents, params=filters)).json()["data"]
    assert matching["total"] == 1 and matching["items"][0]["id"] == archived["resourceId"]
    for change in [{"kinds": "FLOW"}, {"q": "missing"}, {"status": "DRAFT"}]:
        empty = (await c.get(dependents, params={**filters, **change})).json()["data"]
        assert empty["total"] == 0 and empty["items"] == []
    for invalid in [
        {"kinds": "CASE,UNKNOWN"},
        {"status": "PUBLISHED,ARCHIVED"},
        {"kinds": ",".join(["CASE"] * 9)},
    ]:
        response = await c.get(dependents, params=invalid)
        assert response.status_code == 400 and response.json()["code"] == "INVALID_FILTER"
    otherpath = await create(c, ws2, "foreign", case)
    assert (await c.get(otherpath + "/validation-preview")).status_code == 422
    assert (await c.get(path.replace(ws, ws2))).status_code == 404
    assert (await c.get(path.replace(ws, ws2) + "/versions/" + version["id"])).status_code == 404
    assert (await c.get(dependents.replace(ws, ws2), params=filters)).status_code == 404
    wrong = copy.deepcopy(case)
    wrong["document"]["catalogVersionId"] = v["id"]
    await c.put(casepath + "/draft", json={"revision": 1, "content": wrong})
    assert (await c.get(casepath + "/validation-preview")).status_code == 422


async def test_environment_permissions_and_unresolved_identity_registry(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    env = {
        "kind": "ENVIRONMENT",
        "document": {
            "schemaVersion": "1.0",
            "baseURL": "https://example.com",
            "apiBaseURL": "https://example.com",
            "allowedOrigins": ["https://example.com"],
            "locale": "en-US",
            "timezone": "UTC",
            "roles": [
                {
                    "roleKey": "user",
                    "authAdapterVersionId": str(uuid4()),
                    "secretRef": "test",
                    "secretVersionId": str(uuid4()),
                }
            ],
        },
    }
    path = await create(c, ws, "env", env)
    cat = await create(c, ws)
    assert (await c.get(path + "/validation-preview")).status_code == 422
    await new_member(c, ws, role="EDITOR")
    async with client(c, "member@example.com") as editor:
        assert (
            await editor.put(path + "/draft", json={"revision": 1, "content": env})
        ).status_code == 403
        assert (await editor.patch(path, json={"name": "changed"})).status_code == 403
        assert (
            await editor.put(cat + "/draft", json={"revision": 1, "content": env})
        ).status_code == 422
        assert (
            await editor.post(
                cat + "/publish", json={"revision": 1, "validationReceiptId": str(uuid4())}
            )
        ).status_code == 403
        assert (
            await editor.post(
                f"/api/v1/workspaces/{ws}/resources",
                json={"kind": "ENVIRONMENT", "key": "x", "name": "x", "content": env},
            )
        ).status_code == 403


@pytest.mark.parametrize(
    "tamper",
    ["source", "engine", "bundle", "file", "revision", "job", "target", "trust", "attempt"],
)
async def test_publication_rejects_tampered_provenance(site, tamper):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await create(c, ws)
    p, j = await queue(c, path)
    rid, _ = await completed(db, j["id"])
    alias = orm_alias(db.settings)

    def tamper_proof():
        from srv.execution.models import JobRow
        from srv.reports.models import ArtifactRow
        from srv.resources.models import ValidationReceiptRow

        receipts = ValidationReceiptRow.objects.using(alias).filter(business_id=rid)
        jobs = JobRow.objects.using(alias).filter(business_id=j["id"])
        changes = {
            "attempt": {"attempt_id_value": str(uuid4())},
            "trust": {"compiler_trust": "USER_REGISTERED"},
            "source": {"source_hash": "0" * 64},
            "engine": {"engine_version": "999.0.0"},
            "revision": {"revision": 2},
        }
        if tamper in changes:
            assert receipts.update(**changes[tamper]) == 1
        elif tamper == "job":
            assert jobs.update(state="QUEUED") == 1
        elif tamper == "target":
            assert jobs.update(subject_id=str(uuid4())) == 1
        elif tamper in {"bundle", "file"}:
            artifacts = ArtifactRow.objects.using(alias).filter(workspace_id=ws)
            proof = receipts.get()
            digest = proof.compiled_bundle_sha256
            if tamper == "file":
                digest = json.loads(artifacts.get(sha256=digest).content)["files"][0]["sha256"]
            assert artifacts.filter(sha256=digest).update(content=b"corrupted") == 1

    if tamper == "attempt":
        # The current physical foreign key rejects a reference to a nonexistent attempt; the exact MySQL error
        # code is retained for the publish-origin guard regression.
        with pytest.raises(IntegrityError) as rejected:
            await run_orm_transaction(alias, tamper_proof, lock_installation=True)
        assert rejected.value.args[0] == 1452
        return
    await run_orm_transaction(alias, tamper_proof, lock_installation=True)
    r = await c.post(
        path + "/publish", json={"revision": p["revision"], "validationReceiptId": rid}
    )
    assert r.status_code == 409, r.text


async def test_large_document_bounded_lists_and_small_auth_limit(site):
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    data = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"value": "string"},
            "rows": [{"key": "row" + str(i), "values": {"value": "x" * 1000}} for i in range(100)],
        },
    }
    path = await create(c, ws, "large", data)
    assert len(json.dumps(data)) > 65536
    assert (await c.get(path + "/draft")).json()["data"]["content"] == data
    await create(c, ws, "another")
    base = f"/api/v1/workspaces/{ws}/resources"
    page = (await c.get(base + "?size=1")).json()["data"]
    assert len(page["items"]) == 1 and page["totalPages"] > 1
    nextpage = (await c.get(base, params={"size": 1, "page": 2})).json()["data"]
    assert nextpage["items"][0]["id"] != page["items"][0]["id"]
    assert (await c.get(base + "?size=101")).status_code == 400
    assert (
        await c.post("/api/v1/auth/login", json={"email": "a@example.com", "password": "x" * 70000})
    ).status_code == 413
    assert (
        await c.put(
            path + "/draft",
            content=b" " * (2 * 1024 * 1024 + 4097),
            headers={"Content-Type": "application/json"},
        )
    ).status_code == 413


async def test_all_eight_kinds_share_publication_rules(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    fixtures = json.loads(
        Path("packages/contracts/fixtures/compatibility.json").read_text(encoding="utf-8")
    )
    documents = {
        f["value"]["kind"]: copy.deepcopy(f["value"])
        for f in fixtures
        if f["valid"] and f["name"].startswith("asset-") and f["schema"] == "ResourceDocumentV1"
    }
    expected_role = documents["ENVIRONMENT"]["document"]["roles"][0]

    secret = (
        await c.post(
            f"/api/v1/workspaces/{ws}/credentials",
            json={
                "secretRef": expected_role["secretRef"],
                "value": {"token": "synthetic-test-secret"},
                "allowedIdentityIds": ["editor"],
            },
        )
    ).json()["data"]
    adapter = (
        await c.post(
            f"/api/v1/workspaces/{ws}/auth-adapters",
            json={
                "configuration": {
                    "kind": "HTTP_BEARER",
                    "identityPath": "/me",
                    "identityPointer": "/id",
                }
            },
        )
    ).json()["data"]
    expected_role.update(
        secretVersionId=secret["versionId"],
        authAdapterVersionId=adapter["versionId"],
        allowedIdentityIds=["editor"],
    )
    versions = {}
    for kind in [
        "ELEMENT_CATALOG",
        "ASSERTION",
        "DATASET",
        "FLOW",
        "FIXTURE",
        "ENVIRONMENT",
        "CASE",
        "SUITE",
    ]:
        content = documents[kind]
        if kind == "CASE":
            doc = content["document"]
            for field, target in [
                ("catalogVersionId", "ELEMENT_CATALOG"),
                ("fixtureVersionId", "FIXTURE"),
                ("datasetVersionId", "DATASET"),
            ]:
                doc[field] = versions[target]["id"]
            doc["steps"].append(
                {
                    "id": "reuse",
                    "action": "callFlow",
                    "versionId": versions["FLOW"]["id"],
                    "afterAssertions": [
                        {
                            "id": "template",
                            "type": "template",
                            "versionId": versions["ASSERTION"]["id"],
                            "severity": "BLOCK",
                            "expectedSource": "REQ-1",
                        }
                    ],
                }
            )
        if kind == "SUITE":
            content["document"]["cases"][0]["versionId"] = versions["CASE"]["id"]
        path = await create(c, ws, kind.lower(), content)
        version, receipt, snapshot = await publish(c, db, path)
        versions[kind] = version
        assert version["content"] == content
        assert snapshot["entryCaseVersionIds"] == (
            [] if kind not in {"CASE", "SUITE"} else [versions["CASE"]["id"]]
        )
        assert (
            await c.post(path + "/publish", json={"revision": 1, "validationReceiptId": receipt})
        ).json()["data"]["id"] == version["id"]
    assert len(versions) == 8


async def test_literal_uuid_data_is_not_a_reference_and_foreign_receipts_fail(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    content = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"versionId": "string"},
            "rows": [
                {
                    "key": "one",
                    "values": {"versionId": str(uuid4()), "authAdapterVersionId": str(uuid4())},
                }
            ],
        },
    }
    path = await create(c, ws, "literal", content)
    _, receipt, _ = await publish(c, db, path)
    other = await create(c, ws, "second", content)
    response = await c.post(
        other + "/publish", json={"revision": 1, "validationReceiptId": receipt}
    )
    assert response.status_code == 409
    await new_member(c, ws, role="VIEWER")
    async with client(c, "member@example.com") as viewer:
        assert (
            await viewer.put(path + "/draft", json={"revision": 1, "content": content})
        ).status_code == 403
        assert (await viewer.get(path + "/draft")).status_code == 200
    assert (
        await c.post(f"/api/v1/workspaces/{ws}/jobs/{str(uuid4())}/validation-receipt", json={})
    ).status_code == 405


async def test_version_pages_receipt_polling_and_current_membership(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await create(c, ws)
    version, receipt, _ = await publish(c, db, path)
    _, job = await queue(c, path)
    jobpath = f"/api/v1/workspaces/{ws}/jobs/{job['id']}"
    assert (await c.get(jobpath)).json()["data"]["state"] == "FINISHED"
    assert (await c.get(jobpath + "/validation-receipt")).json()["data"]["id"] == receipt
    await c.put(path + "/draft", json={"revision": 1, "content": CATALOG})
    second, _, _ = await publish(c, db, path)
    page = (await c.get(path + "/versions?size=1")).json()["data"]
    assert page["items"][0]["id"] == version["id"]
    page = (await c.get(path + "/versions", params={"size": 1, "page": 2})).json()["data"]
    assert page["items"][0]["id"] == second["id"] and page["totalPages"] == 2
    uid = await new_member(c, ws, role="VIEWER")
    async with client(c, "member@example.com") as viewer:
        assert (await viewer.get(jobpath)).status_code == 200
        await c.put(
            f"/api/v1/workspaces/{ws}/members/{uid}", json={"role": "VIEWER", "status": "DISABLED"}
        )
        for route in [
            path,
            path + "/draft",
            path + "/versions",
            path + "/versions/" + version["id"],
            path + "/dependents",
            path + "/validation-preview",
            jobpath,
            jobpath + "/validation-receipt",
        ]:
            assert (await viewer.get(route)).status_code == 403


async def test_native_job_diagnostics_receipt_history_and_scope(site):
    """Verify the publication boundaries of compilation diagnostics, device receipts, scope, and historical receipts.

    Confirm the old job-view entry point is disabled.
    """

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    foreign = await workspace(c, "other-jobs")
    path = await create(c, ws)
    preview, job = await queue(c, path)
    failed_path = await create(c, ws, "failed-catalog")
    _, failed_job = await queue(c, failed_path)
    member_id = await new_member(c, ws, role="VIEWER")

    job_path = f"/api/v1/workspaces/{ws}/jobs/{job['id']}"
    receipt_path = job_path + "/validation-receipt"
    pending = await c.get(receipt_path)
    assert pending.status_code == 409 and pending.json()["code"] == "VALIDATION_RECEIPT_UNAVAILABLE"
    queued = await c.get(job_path)
    assert queued.is_success and queued.json()["data"]["state"] == "QUEUED"

    receipt_id, _ = await completed(db, job["id"])
    diagnostic = {
        "code": "UNKNOWN_ELEMENT",
        "path": "/elements/0",
        "pathStatus": "EXACT",
        "message": "A referenced element does not exist",
    }
    alias = orm_alias(db.settings)

    def save_diagnostics():
        from srv.execution.models import AttemptRow, JobRow

        jobs = JobRow.objects.using(alias)
        recorded = jobs.get(business_id=job["id"])
        assert (
            AttemptRow.objects.using(alias)
            .filter(business_id=recorded.active_attempt_id)
            .update(facts={"errorCode": "INTERNAL_LEGACY", "diagnostics": [diagnostic]})
            == 1
        )
        assert (
            jobs.filter(business_id=failed_job["id"]).update(
                state="FINISHED",
                outcome_value="ERROR",
                has_outcome=True,
                server_compilation_id_value=str(uuid4()),
                has_server_compilation_id=True,
                server_compile_result={
                    "errorCode": "invalid non-public code",
                    "diagnostics": [diagnostic],
                    "rawLog": "private compiler diagnostic",
                },
            )
            == 1
        )

    await run_orm_transaction(alias, save_diagnostics, lock_installation=True)
    details = (await c.get(job_path)).json()["data"]
    assert details["errorCode"] == "INTERNAL_LEGACY" and details["diagnostics"] == [diagnostic]
    failed_read = await c.get(f"/api/v1/workspaces/{ws}/jobs/{failed_job['id']}")
    assert failed_read.is_success and "private compiler diagnostic" not in failed_read.text
    failed_data = failed_read.json()["data"]
    assert failed_data["diagnostics"] == [diagnostic] and "errorCode" not in failed_data

    receipt = (await c.get(receipt_path)).json()["data"]
    assert receipt["id"] == receipt_id and receipt["revision"] == preview["revision"]
    assert receipt["runtimeId"] and receipt["attemptId"] == details["activeAttemptId"]
    assert "serverCompilationId" not in receipt
    foreign_job = f"/api/v1/workspaces/{foreign}/jobs/{job['id']}"
    assert (await c.get(foreign_job)).json()["code"] == "JOB_NOT_FOUND"
    assert (await c.get(foreign_job + "/validation-receipt")).status_code == 404

    published = await c.post(
        path + "/publish", json={"revision": 1, "validationReceiptId": receipt_id}
    )
    assert published.status_code == 201, published.text
    update = await c.put(path + "/draft", json={"revision": 1, "content": CATALOG})
    assert update.is_success and update.json()["data"]["revision"] == 2
    unchanged = await c.get(receipt_path)
    assert unchanged.is_success and unchanged.json()["data"] == receipt
    stale = await c.post(path + "/publish", json={"revision": 2, "validationReceiptId": receipt_id})
    assert stale.status_code == 409 and stale.json()["code"] == "INVALID_RECEIPT"

    server_path = await create(c, ws, "server-catalog")
    server_preview, server_job = await queue(c, server_path)
    server_receipt, _ = await completed(db, server_job["id"])
    compilation = str(uuid4())

    def make_server_proof():
        from srv.execution.models import JobRow
        from srv.resources.models import ValidationReceiptRow

        assert (
            JobRow.objects.using(alias)
            .filter(business_id=server_job["id"])
            .update(
                active_attempt_id_value="",
                has_active_attempt_id=False,
                server_compilation_id_value=compilation,
                has_server_compilation_id=True,
                outcome_value="PASSED",
                has_outcome=True,
            )
            == 1
        )
        assert (
            ValidationReceiptRow.objects.using(alias)
            .filter(business_id=server_receipt)
            .update(
                runtime_id_value="",
                has_runtime_id=False,
                attempt_id_value="",
                has_attempt_id=False,
                server_compilation_id_value=compilation,
                has_server_compilation_id=True,
            )
            == 1
        )

    await run_orm_transaction(alias, make_server_proof, lock_installation=True)
    server_receipt_path = f"/api/v1/workspaces/{ws}/jobs/{server_job['id']}/validation-receipt"
    server_read = await c.get(server_receipt_path)
    assert server_read.is_success, server_read.text
    server_data = server_read.json()["data"]
    assert server_data["id"] == server_receipt and server_data["serverCompilationId"] == compilation
    assert "runtimeId" not in server_data and "attemptId" not in server_data
    server_published = await c.post(
        server_path + "/publish",
        json={"revision": server_preview["revision"], "validationReceiptId": server_receipt},
    )
    assert server_published.status_code == 201, server_published.text

    async with client(c, "member@example.com") as viewer:
        assert (await viewer.get(receipt_path)).is_success
        assert (await viewer.get(foreign_job)).status_code == 403
        disabled = await c.put(
            f"/api/v1/workspaces/{ws}/members/{member_id}",
            json={"role": "VIEWER", "status": "DISABLED"},
        )
        assert disabled.is_success
        assert (await viewer.get(job_path)).status_code == 403
        assert (await viewer.get(receipt_path)).status_code == 403


async def test_dependency_limit_counts_root_and_pending_ancestors(site, monkeypatch):
    from srv.resources.services import resource as services

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    catalog = await create(c, ws)
    version, _, _ = await publish(c, db, catalog)
    content = {
        "kind": "CASE",
        "document": {
            "schemaVersion": "1.0",
            "caseKey": "read",
            "title": "Read",
            "kind": "READ",
            "roleKey": "user",
            "catalogVersionId": version["id"],
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    }
    path = await create(c, ws, "case", content)
    monkeypatch.setattr(services, "ASSET_LIMIT", 1)
    response = await c.get(path + "/validation-preview")
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "DEPENDENCY_LIMIT"


async def test_engine_change_cannot_republish_same_immutable_revision(site):
    """Use a real second application instance with the new engine configuration to revalidate the same revision.

    It must generate a job with a different source and refuse to overwrite the old published version. The test no longer
    modifies module constants because the HTTP service already receives the selection through explicit Settings.

    The two applications share the isolated database but each has its own determined runtime configuration. The new
    preview's and new Job's differences are explicitly verified before creating the receipt. The old version is still
    read by the original application, confirming the historical response was not rewritten by the new configuration.
    """
    import httpx
    from control_fixture import bind_loopback_sockets, listen_control
    from srv.config.settings import Settings

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await create(c, ws)
    old, _, original_snapshot = await publish(c, db, path)
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    settings = Settings(
        database_url=db.settings.database_url,
        public_url=origin,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        validation_engine_version="0.2.0",
    )
    async with listen_control(settings, db, sockets):
        async with httpx.AsyncClient(
            base_url=origin, headers={"Origin": origin}, trust_env=False
        ) as current:
            state = await current.get("/api/v1/setup")
            current.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
            assert (await login(current)).status_code == 200
            preview, job = await queue(current, path)
            assert preview["engineVersion"] == "0.2.0"
            assert preview["sourceHash"] != original_snapshot["sourceHash"]
            receipt, _ = await completed(db, job["id"])
            response = await current.post(
                path + "/publish", json={"revision": 1, "validationReceiptId": receipt}
            )
            assert response.status_code == 409, response.text
            assert (await c.get(path + "/versions/" + old["id"])).json()["data"] == old


@pytest.mark.parametrize("changed_bytes", [False, True])
async def test_revalidation_requires_identical_compiled_artifacts(site, changed_bytes):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await create(c, ws)
    old, receipt_id, _ = await publish(c, db, path)
    alias = orm_alias(db.settings)

    def enqueue_revalidation():
        from srv.execution.models import JobRow
        from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
        from srv.resources.models import ValidationReceiptRow

        original = ValidationReceiptRow.objects.using(alias).get(business_id=receipt_id)
        jobs = JobRow.objects.using(alias)
        first = jobs.get(business_id=original.job_id)
        job_id = str(uuid4())
        manifest = json.loads(read_native_artifact(alias, ws, first.manifest_hash).content)
        manifest["jobId"] = job_id
        digest = store_native_artifact(alias, ws, canonical_bytes(manifest), first.created_by)
        jobs.create(
            business_id=job_id,
            workspace_id=ws,
            kind="VALIDATE",
            subject_id=first.subject_id,
            state="QUEUED",
            snapshot_hash=first.snapshot_hash,
            manifest_hash=digest,
            required_capabilities=first.required_capabilities,
            initiator_user_id=first.initiator_user_id,
            created_by=first.created_by,
            updated_by=first.updated_by,
            created_at=database_utc(alias),
        )
        return job_id

    job_id = await run_orm_transaction(alias, enqueue_revalidation, lock_installation=True)
    second_id, _ = await completed(db, job_id)
    if changed_bytes:

        def replace_compiler_output():
            from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
            from srv.resources.models import ValidationReceiptRow

            receipts = ValidationReceiptRow.objects.using(alias).filter(business_id=second_id)
            receipt = receipts.get()
            descriptor = json.loads(
                read_native_artifact(alias, ws, receipt.compiled_bundle_sha256).content
            )
            body = b"// different compiler bytes\nexport const different = true;\n"
            digest = store_native_artifact(alias, ws, body, receipt.created_by, "text/typescript")
            descriptor["files"][0].update(sha256=digest, sizeBytes=len(body))
            digest = store_native_artifact(
                alias, ws, canonical_bytes(descriptor), receipt.created_by
            )
            assert receipts.update(compiled_bundle_sha256=digest) == 1

        await run_orm_transaction(alias, replace_compiler_output, lock_installation=True)
    response = await c.post(
        path + "/publish", json={"revision": 1, "validationReceiptId": second_id}
    )
    assert response.status_code == (409 if changed_bytes else 201), response.text

    def verify_original():
        from srv.resources.models import ResourceVersionRow

        assert (
            ResourceVersionRow.objects.using(alias).get(business_id=old["id"]).receipt_id
            == receipt_id
        )

    await run_orm_transaction(alias, verify_original)


async def test_named_dataset_dependency_uses_only_local_published_version(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    other = await workspace(c, "other")
    catalog, _, _ = await publish(c, db, await create(c, ws))
    dataset = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"versionId": "string"},
            "rows": [{"key": "one", "values": {"versionId": str(uuid4())}}],
        },
    }
    path = await create(c, ws, "names", dataset)
    local, _, _ = await publish(c, db, path)
    foreign, _, _ = await publish(c, db, await create(c, other, "remote", dataset))
    case = {
        "kind": "CASE",
        "document": {
            "schemaVersion": "1.0",
            "caseKey": "read",
            "title": "Read",
            "kind": "READ",
            "roleKey": "user",
            "catalogVersionId": catalog["id"],
            "datasetBindings": {"names": local["id"]},
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    }
    target = await create(c, ws, "read", case)
    version, _, snap = await publish(c, db, target)
    assert {a["versionId"] for a in snap["assets"]} == {version["id"], local["id"], catalog["id"]}
    assert (await c.get(path + "/dependents")).json()["data"]["items"][0]["id"] == version[
        "resourceId"
    ]
    case["document"]["datasetBindings"]["names"] = foreign["id"]
    foreign_target = await create(c, ws, "reject", case)
    assert (await c.get(foreign_target + "/validation-preview")).status_code == 422


async def test_compiled_file_pages_verify_publication_before_projection(site):

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = await create(c, ws)
    preview, job = await queue(c, base)
    paths = ["validation.ts", "source/context.ts"] + [
        f"cases/00000000-0000-4000-8000-{i:012d}.test.ts" for i in range(31)
    ]
    receipt, _ = await completed(db, job["id"], source_paths=paths)
    published = await c.post(
        base + "/publish", json={"revision": preview["revision"], "validationReceiptId": receipt}
    )
    assert published.status_code == 201, published.text
    source = base + "/versions/" + published.json()["data"]["id"] + "/compiled-source"
    page = await c.get(source + "/files", params={"q": "CASES", "page": 3, "size": 12})
    assert page.status_code == 200, page.text
    result = page.json()["data"]
    assert result["total"] == 31 and [f["path"] for f in result["items"]] == paths[26:]
    chosen = await c.get(source + "/files", params={"exactPath": "source/context.ts"})
    chosen_meta = chosen.json()["data"]["items"][0]
    assert chosen_meta["path"] == "source/context.ts"
    async with httpx.AsyncClient(
        base_url=str(c.base_url), cookies=c.cookies, headers=c.headers
    ) as raw:
        body = await raw.get(source, params={"path": chosen_meta["path"]})
    assert body.status_code == 200 and body.headers["content-type"] == "text/plain; charset=utf-8"
    assert body.headers["content-security-policy"] == "default-src 'none'; sandbox"
    assert body.headers["cache-control"] == "private, no-store"
    assert sha256(body.content).hexdigest() == chosen_meta["sha256"]
    other = await workspace(c, "unrelated")
    assert (await c.get(source.replace(ws, other) + "/files")).status_code == 404
