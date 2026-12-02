import asyncio
import copy
import json
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from migration_history import change_revision, seed_legacy_admin, seed_legacy_workspace
from sqlalchemy import select
from test_auth import setup, login
from test_workspace import workspace, new_member, client
from veriq_server.auth.authorization import WorkspaceScope
from veriq_server.contracts import canonical_bytes, asset_source_hash
from veriq_server.db import (
    Artifact,
    Job,
    ValidationReceipt,
    Runtime,
    RuntimeBinding,
    Attempt,
    Workspace,
    WorkspaceMember,
)
from veriq_server.service import initialize, lock_installation, now
from veriq_server.services.resource import ResourceService
from veriq_server.validation import validate_api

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
    """通过 MySQL 验证草稿创建和修订的重放与并发版本。"""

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
    first = await c.post(route, json=data)
    assert first.status_code == 201, first.text
    resource_id = first.json()["data"]["id"]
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
    """原修订的安装故障可以重新校验并保留失败历史，源码语义错误继续复用原作业，避免重复消耗编译资源。"""
    _, db = site
    owner = await initialize(
        db,
        {
            "installationSecret": "operator-secret",
            "email": "retry@example.test",
            "displayName": "Job owner",
            "password": "Isolated fixture password!",
        },
    )
    scope = WorkspaceScope(str(uuid4()))
    async with db.sessions.begin() as session:
        await lock_installation(session)
        session.add(Workspace(id=scope.workspace_id, key="retry", name="Retry", created_at=now()))
        await session.flush()
        session.add(
            WorkspaceMember(
                workspace_id=scope.workspace_id, user_id=owner.id, role="OWNER", status="ACTIVE"
            )
        )
        await session.flush()
        service = ResourceService(session, owner)
        resource = await service.create(
            scope,
            {"kind": CATALOG["kind"], "key": "catalog", "name": "Catalog", "content": CATALOG},
        )
        preview = await service.preview(scope, resource["id"])
        original = await service.validate(scope, resource["id"], 1, preview["sourceHash"])
    async with db.sessions.begin() as session:
        await lock_installation(session)
        row = await session.get(Job, original["id"])
        row.state = "FINISHED"
        row.outcome = "ERROR"
        row.server_compilation_id = str(uuid4())
        row.server_compile_result = {"errorCode": code}

    async with db.sessions.begin() as session:
        await lock_installation(session)
        service = ResourceService(session, owner)
        current = await service.validate(scope, resource["id"], 1, preview["sourceHash"])
    validate_api("JobDTO", current)
    assert (current["id"] != original["id"]) is retryable
    assert current["state"] == ("QUEUED" if retryable else "FINISHED")
    async with db.sessions.begin() as session:
        await lock_installation(session)
        service = ResourceService(session, owner)
        assert await service.validate(scope, resource["id"], 1, preview["sourceHash"]) == current
        failed = await session.get(Job, original["id"])
        assert failed.state == "FINISHED"
        assert failed.outcome == "ERROR"
        assert failed.server_compile_result == {"errorCode": code}


async def completed(db, job_id, *, connected=False, source_paths=()):
    async with db.sessions.begin() as s:
        job = await s.get(Job, job_id)
        source = await s.get(Artifact, (job.workspace_id, job.snapshot_hash))
        snapshot = json.loads(source.content)
        assert asset_source_hash(snapshot) == snapshot["sourceHash"]
        target = snapshot["validationTarget"]
        body = b"// T04 test fixture: retained compilation bytes\nexport {};\n"
        digest = sha256(body).hexdigest()
        if not await s.get(Artifact, (job.workspace_id, digest)):
            s.add(
                Artifact(
                    workspace_id=job.workspace_id,
                    sha256=digest,
                    content=body,
                    size_bytes=len(body),
                    media_type="text/typescript",
                )
            )
            await s.flush()
        bundle = {
            "schemaVersion": "1.0",
            "sourceHash": snapshot["sourceHash"],
            "engineVersion": snapshot["engineVersion"],
            "compilerVersion": "0.1.0",
            "runnerSdkVersion": "0.1.0",
            "entrypoints": [
                {"caseVersionId": v, "path": "entry.ts"} for v in snapshot["entryCaseVersionIds"]
            ],
            "files": [{"path": "entry.ts", "sha256": digest, "sizeBytes": len(body)}],
            "dependencies": [
                {"name": "@veriq/runner-sdk", "version": "0.1.0", "integrity": "sha256-" + digest}
            ],
        }
        bundle["files"].extend(
            {"path": path, "sha256": digest, "sizeBytes": len(body)} for path in source_paths
        )
        if any(a["kind"] == "DATASET" for a in snapshot["assets"]):
            from veriq_server.auth.authorization import WorkspaceScope
            from veriq_server.repositories.resource import ResourceRepository

            repo = ResourceRepository(s, WorkspaceScope(job.workspace_id))
            retained = (
                {k: v for k, v in snapshot.items() if k != "validationTarget"}
                if snapshot["entryCaseVersionIds"]
                else snapshot
            )
            if connected:
                from veriq_server.services.connected_datasets import project_source

                retained = project_source(retained)
            else:
                # 历史编译回执使用原始快照的摘要并移除联网能力要求，联网夹具则按任务的投影清单写入对应源成员。
                manifest = json.loads((await repo.artifact(job.manifest_hash)).content)
                manifest["snapshotSha256"] = job.snapshot_hash
                job.manifest_hash = await repo.store(canonical_bytes(manifest))
                job.required_capabilities = {
                    k: v for k, v in job.required_capabilities.items() if k != "connectedDatasets"
                }
            source_bytes = canonical_bytes(retained)
            source_digest = await repo.store(source_bytes)
            bundle["files"].append(
                {
                    "path": "source/asset-snapshot.json",
                    "sha256": source_digest,
                    "sizeBytes": len(source_bytes),
                }
            )
        if not snapshot["entryCaseVersionIds"]:
            bundle["validationOnly"] = True
        raw = canonical_bytes(bundle)
        digest = sha256(raw).hexdigest()
        if not await s.get(Artifact, (job.workspace_id, digest)):
            s.add(
                Artifact(
                    workspace_id=job.workspace_id,
                    sha256=digest,
                    content=raw,
                    size_bytes=len(raw),
                    media_type="application/json",
                )
            )
            await s.flush()
        runtime_id, attempt_id = str(uuid4()), str(uuid4())
        s.add(
            Runtime(
                id=runtime_id,
                owner_user_id=job.created_by,
                name="T04 provenance fixture",
                location="CONNECTED_LOCAL",
                trust_status="MANAGED",
                capabilities={
                    "engineVersion": "0.1.0",
                    "os": "linux",
                    "arch": "x64",
                    "browsers": ["chromium"],
                },
                created_at=now(),
            )
        )
        await s.flush()
        s.add(
            RuntimeBinding(
                runtime_id=runtime_id,
                workspace_id=job.workspace_id,
                active=True,
                shared_with_workspace=False,
                allow_credential_delivery=False,
            )
        )
        await s.flush()
        s.add(
            Attempt(
                id=attempt_id,
                workspace_id=job.workspace_id,
                job_id=job.id,
                runtime_id=runtime_id,
                attempt_no=1,
                snapshot_hash=job.snapshot_hash,
                manifest_hash=job.manifest_hash,
                lease_token_hash="0" * 64,
                fencing_token=1,
                lease_expires_at=now(),
                phase="FINISHED",
                outcome="PASSED",
                capacity_state="RELEASED",
                facts={},
                last_sequence=0,
                created_at=now(),
            )
        )
        await s.flush()
        job.state = "FINISHED"
        job.active_attempt_id = attempt_id
        job.fence = 1
        receipt = ValidationReceipt(
            id=str(uuid4()),
            workspace_id=job.workspace_id,
            resource_id=target["resourceId"],
            job_id=job.id,
            runtime_id=runtime_id,
            attempt_id=job.active_attempt_id,
            compiler_trust="MANAGED",
            revision=target["revision"],
            source_hash=snapshot["sourceHash"],
            engine_version=snapshot["engineVersion"],
            compiled_bundle_sha256=digest,
            validated_at=now(),
        )
        s.add(receipt)
        return receipt.id, snapshot


async def publish(c, db, path):
    preview, job = await queue(c, path)
    receipt, snapshot = await completed(db, job["id"])
    r = await c.post(
        path + "/publish", json={"revision": preview["revision"], "validationReceiptId": receipt}
    )
    assert r.status_code == 201, r.text
    assert r.json()["data"]["id"] == preview["candidateVersionId"]
    return r.json()["data"], receipt, snapshot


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
    async with db.sessions() as s:
        assert not (await s.execute(select(ValidationReceipt))).scalars().all()
        persisted = await s.get(Job, job["id"])
        snapshot = json.loads((await s.get(Artifact, (ws, persisted.snapshot_hash))).content)
        assert snapshot["entryCaseVersionIds"] == []
        assert len(snapshot["assets"]) == 1 and snapshot["assets"][0]["kind"] == "ELEMENT_CATALOG"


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
    assert (await c.get(path + "/dependents")).json()["data"]["items"][0]["id"] == v["resourceId"]
    otherpath = await create(c, ws2, "foreign", case)
    assert (await c.get(otherpath + "/validation-preview")).status_code == 422
    assert (await c.get(path.replace(ws, ws2))).status_code == 404
    assert (await c.get(path.replace(ws, ws2) + "/versions/" + version["id"])).status_code == 404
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
    if tamper == "attempt":
        from sqlalchemy.exc import IntegrityError

        # 当前迁移使用逻辑引用触发器拒绝不存在的尝试，并保留 MySQL 引用冲突错误码。
        with pytest.raises(IntegrityError) as rejected:
            async with db.sessions.begin() as s:
                r = await s.get(ValidationReceipt, rid)
                r.attempt_id = str(uuid4())
                await s.flush()
        assert rejected.value.orig.args[0] == 1452
        return
    async with db.sessions.begin() as s:
        r = await s.get(ValidationReceipt, rid)
        job = await s.get(Job, j["id"])
        if tamper == "trust":
            r.compiler_trust = "USER_REGISTERED"
        if tamper == "source":
            r.source_hash = "0" * 64
        if tamper == "engine":
            r.engine_version = "999.0.0"
        if tamper == "revision":
            r.revision = 2
        if tamper == "job":
            job.state = "QUEUED"
        if tamper == "target":
            job.subject_id = str(uuid4())
        if tamper in {"bundle", "file"}:
            a = await s.get(Artifact, (ws, r.compiled_bundle_sha256))
            if tamper == "file":
                a = await s.get(Artifact, (ws, json.loads(a.content)["files"][0]["sha256"]))
            a.content = b"corrupted"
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
        "ASSERTION_TEMPLATE",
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
                            "versionId": versions["ASSERTION_TEMPLATE"]["id"],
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
    """停用旧作业查阅，核对编译诊断、设备回执、作用域和历史回执的发布边界。"""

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
    async with db.sessions.begin() as session:
        recorded = await session.get(Job, job["id"])
        attempt = await session.get(Attempt, recorded.active_attempt_id)
        attempt.facts = {"errorCode": "INTERNAL_LEGACY", "diagnostics": [diagnostic]}
        failed = await session.get(Job, failed_job["id"])
        failed.state, failed.outcome = "FINISHED", "ERROR"
        failed.server_compilation_id = str(uuid4())
        failed.server_compile_result = {
            "errorCode": "invalid non-public code",
            "diagnostics": [diagnostic],
            "rawLog": "private compiler diagnostic",
        }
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
    async with db.sessions.begin() as session:
        row = await session.get(Job, server_job["id"])
        row.active_attempt_id = None
        row.server_compilation_id = compilation
        row.outcome = "PASSED"
        await session.flush()
        proof = await session.get(ValidationReceipt, server_receipt)
        proof.runtime_id = None
        proof.attempt_id = None
        proof.server_compilation_id = compilation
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


async def test_resource_migration_preserves_workspace_and_members(historical_site):
    ws = None

    async def prepare(db):
        nonlocal ws
        async with db.engine.connect() as connection:
            await change_revision(connection, "0002_workspaces")
            user = await seed_legacy_admin(connection)
            ws = await seed_legacy_workspace(connection, user)
            await connection.commit()

    async with historical_site(prepare) as (c, db):
        assert ws is not None
        assert (await login(c)).status_code == 200
        async with db.sessions() as s:
            assert (await s.get(Workspace, ws)).key == "alpha"
            assert (
                await s.execute(select(WorkspaceMember).where(WorkspaceMember.workspace_id == ws))
            ).scalar_one().role == "OWNER"
        assert (await c.get(f"/api/v1/workspaces/{ws}")).status_code == 200
        await create(c, ws)


async def test_dependency_limit_counts_root_and_pending_ancestors(site, monkeypatch):
    from veriq_server.services import resource as services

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
    """通过真实第二个应用实例使用新引擎配置重新校验同一修订，必须生成不同来源的任务并拒绝覆盖旧发布版本；
    测试不再修改模块常量，因为 HTTP 服务已由显式 Settings 注入选择。

    两个应用共享隔离数据库，但分别拥有确定的运行配置。新预览与新 Job 的差异在创建回执前明确验证。旧版本仍由原应用读取，
    确认历史响应没有被新配置改写。
    """
    import httpx
    from tornado.netutil import bind_sockets
    from control_fixture import listen_control
    from veriq_server.settings import Settings

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    path = await create(c, ws)
    old, _, original_snapshot = await publish(c, db, path)
    sockets = bind_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    settings = Settings(
        database_url=db.engine.url.render_as_string(hide_password=False),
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
    async with db.sessions.begin() as s:
        original = await s.get(ValidationReceipt, receipt_id)
        first = await s.get(Job, original.job_id)
        job_id = str(uuid4())
        manifest = json.loads((await s.get(Artifact, (ws, first.manifest_hash))).content)
        manifest["jobId"] = job_id
        raw = canonical_bytes(manifest)
        digest = sha256(raw).hexdigest()
        s.add(
            Artifact(
                workspace_id=ws,
                sha256=digest,
                content=raw,
                size_bytes=len(raw),
                media_type="application/json",
            )
        )
        await s.flush()
        s.add(
            Job(
                id=job_id,
                workspace_id=ws,
                kind="VALIDATE",
                subject_id=first.subject_id,
                state="QUEUED",
                snapshot_hash=first.snapshot_hash,
                manifest_hash=digest,
                required_capabilities=first.required_capabilities,
                created_by=first.created_by,
                created_at=now(),
            )
        )
    second_id, _ = await completed(db, job_id)
    if changed_bytes:
        async with db.sessions.begin() as s:
            receipt = await s.get(ValidationReceipt, second_id)
            descriptor = json.loads(
                (await s.get(Artifact, (ws, receipt.compiled_bundle_sha256))).content
            )
            body = b"// different compiler bytes\nexport const different = true;\n"
            digest = sha256(body).hexdigest()
            s.add(
                Artifact(
                    workspace_id=ws,
                    sha256=digest,
                    content=body,
                    size_bytes=len(body),
                    media_type="text/typescript",
                )
            )
            descriptor["files"][0].update(sha256=digest, sizeBytes=len(body))
            raw = canonical_bytes(descriptor)
            digest = sha256(raw).hexdigest()
            s.add(
                Artifact(
                    workspace_id=ws,
                    sha256=digest,
                    content=raw,
                    size_bytes=len(raw),
                    media_type="application/json",
                )
            )
            await s.flush()
            receipt.compiled_bundle_sha256 = digest
    response = await c.post(
        path + "/publish", json={"revision": 1, "validationReceiptId": second_id}
    )
    assert response.status_code == (409 if changed_bytes else 201), response.text
    async with db.sessions() as s:
        from veriq_server.db import ResourceVersion

        assert (await s.get(ResourceVersion, old["id"])).receipt_id == receipt_id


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
