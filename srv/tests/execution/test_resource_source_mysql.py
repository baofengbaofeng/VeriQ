import asyncio
import json
import os
import shutil
import tempfile
from functools import partialmethod
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from test_auth import setup, login
from test_workspace import workspace, new_member, client
from test_lease_mysql import device
from test_agent_mysql import business_service as business_service
from runtime_fixture import runtime_browser_executable, server_compile_once
import test_http_datasets
from test_engine_capabilities_mysql import _settings_with_inventory, _write_inventory
from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.devices.models import RuntimeRow
from srv.execution.models import (
    AttemptEventRow,
    AttemptRow,
    CapacityPoolRow,
    CaseExecutionRow,
    ExecutionPlanRow,
    JobRow,
    RunRow,
)
from srv.execution.services.candidate_sources_orm import CandidateSources
from srv.execution.services.revalidation_orm import (
    RevalidationRequest,
    ValidatedBundle,
    revalidate_bundle,
)
from srv.persistence.django_orm import orm_alias, run_orm_connection, run_orm_transaction
from srv.reports.models import ArtifactRow, AttemptUploadRow
from srv.resources.models import ResourceVersionRow, ValidationReceiptRow
from srv.config.settings import Settings

shared_dataset_deployment = test_http_datasets.shared_dataset_deployment


async def test_published_source_exact_bytes_integrity_scope_and_current_membership(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    other_ws = await workspace(c, "other")
    created = await c.post(
        f"/api/v1/workspaces/{ws}/resources",
        json={
            "kind": "ELEMENT_CATALOG",
            "key": "catalog",
            "name": "Catalog",
            "content": {
                "kind": "ELEMENT_CATALOG",
                "document": {
                    "schemaVersion": "1.0",
                    "elements": [{"key": "name", "locator": {"by": "veriqId", "value": "name"}}],
                },
            },
        },
    )
    assert created.status_code == 201
    rid = created.json()["data"]["id"]
    base = f"/api/v1/workspaces/{ws}/resources/{rid}"
    preview = (await c.get(base + "/validation-preview")).json()["data"]
    queued = await c.post(
        base + "/validate",
        json={"revision": preview["revision"], "sourceHash": preview["sourceHash"]},
    )
    assert queued.status_code == 202
    job_id = queued.json()["data"]["id"]
    assert (
        await c.get(f"/api/v1/workspaces/{ws}/jobs/{job_id}/validation-receipt")
    ).status_code == 409
    # The test uses the Node packaging script to prepare a real engine release, then writes the inventory
    # into the approved list; an independent Worker uses the release bytes directly.
    process = await asyncio.create_subprocess_exec(
        "node",
        "tests/e2e/browser/support/prepare-editor-agent.mjs",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    assert process.returncode == 0, stderr.decode()
    release = Path(".superpowers/cache/t11/release").resolve()
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    approved = Path(env["approved_engine_inventory_path"])
    previous = approved.read_bytes() if approved.exists() else None
    try:
        approved.write_bytes((release / "inventory.json").read_bytes())
        await server_compile_once(db, release)
        status = (await c.get(f"/api/v1/workspaces/{ws}/jobs/{job_id}")).json()["data"]
        assert status["state"] == "FINISHED" and status["outcome"] == "PASSED"
        receipt = (await c.get(f"/api/v1/workspaces/{ws}/jobs/{job_id}/validation-receipt")).json()[
            "data"
        ]
        assert receipt["serverCompilationId"] and "runtimeId" not in receipt
        published = await c.post(
            base + "/publish",
            json={"revision": preview["revision"], "validationReceiptId": receipt["id"]},
        )
        assert published.status_code == 201
        vid = published.json()["data"]["id"]
        source = base + f"/versions/{vid}/compiled-source"
        metadata = (await c.get(source)).json()["data"]
        assert metadata["descriptorSha256"] == receipt["compiledBundleSha256"]
        assert metadata["files"] and all(f["path"].endswith(".ts") for f in metadata["files"])
        file = metadata["files"][0]
        found = await c.get(source + "/files", params={"q": file["path"], "size": 1})
        assert found.status_code == 200, found.text
        assert found.json()["data"]["items"] == [file]
        beyond = await c.get(source + "/files", params={"page": 9, "size": 1})
        assert beyond.json()["data"]["items"] == []
        assert beyond.json()["data"]["total"] == len(metadata["files"])
        async with httpx.AsyncClient(
            base_url=str(c.base_url), cookies=c.cookies, headers=c.headers
        ) as raw:
            response = await raw.get(source, params={"path": file["path"]})
            assert response.status_code == 200
            actual = response.content
            assert sha256(actual).hexdigest() == file["sha256"] and len(actual) == file["sizeBytes"]
            assert response.headers["Content-Type"].startswith("text/plain")
            assert response.headers["X-Content-Type-Options"] == "nosniff"
            assert response.headers["Cache-Control"] == "private, no-store"
            assert "sandbox" in response.headers["Content-Security-Policy"]
            for path in [
                "package.json",
                "../../etc/passwd",
                file["sha256"],
                "trace.zip",
                "source/asset-snapshot.json",
            ]:
                assert (await raw.get(source, params={"path": path})).status_code == 404
            foreign = source.replace(f"/workspaces/{ws}/", f"/workspaces/{other_ws}/")
            assert (await raw.get(foreign, params={"path": file["path"]})).status_code == 404
            second = await c.post(
                f"/api/v1/workspaces/{ws}/resources",
                json={
                    "kind": "DATASET",
                    "key": "data",
                    "name": "Data",
                    "content": {
                        "kind": "DATASET",
                        "document": {
                            "schemaVersion": "1.0",
                            "columns": {"name": "string"},
                            "rows": [{"key": "one", "values": {"name": "literal"}}],
                        },
                    },
                },
            )
            assert second.status_code == 201
            mismatched = source.replace(
                f"/resources/{rid}/", f"/resources/{second.json()['data']['id']}/"
            )
            assert (await raw.get(mismatched, params={"path": file["path"]})).status_code == 404
            # Keep the compilation descriptor and receipt unchanged; first change the saved source bytes, then
            # restore the bytes and change the recorded length; both download requests should return 409.
            artifact = ArtifactRow.objects.using(orm_alias(db.settings)).filter(
                workspace_id=ws, sha256=file["sha256"]
            )
            assert await artifact.aupdate(content=actual + b"tampered") == 1
            corrupt = await raw.get(source, params={"path": file["path"]})
            assert corrupt.status_code == 409 and corrupt.json()["code"] == "INVALID_ARTIFACT"
            assert await artifact.aupdate(content=actual, size_bytes=len(actual) + 1) == 1
            assert (await raw.get(source, params={"path": file["path"]})).status_code == 409
            assert await artifact.aupdate(size_bytes=len(actual)) == 1
            assert (await raw.get(source, params={"path": file["path"]})).content == actual
        uid = await new_member(c, ws, "source-viewer@example.com", "VIEWER")
        async with client(c, "source-viewer@example.com") as viewer:
            assert (await viewer.get(source, params={"path": file["path"]})).status_code == 200
            assert (await viewer.get(foreign, params={"path": file["path"]})).status_code == 403
            assert (await c.delete(f"/api/v1/workspaces/{ws}/members/{uid}")).status_code == 200
            assert (await viewer.get(source, params={"path": file["path"]})).status_code == 403
        # Use the server Worker to compile a case referencing a missing element, checking that the public error
        # code is UNKNOWN_ELEMENT and the receipt query returns 409.
        bad = await c.post(
            f"/api/v1/workspaces/{ws}/resources",
            json={
                "kind": "CASE",
                "key": "bad",
                "name": "Bad",
                "content": {
                    "kind": "CASE",
                    "document": {
                        "schemaVersion": "1.0",
                        "caseKey": "bad",
                        "title": "Bad",
                        "kind": "READ",
                        "roleKey": "reader",
                        "catalogVersionId": vid,
                        "steps": [{"id": "missing", "action": "click", "target": "missing"}],
                    },
                },
            },
        )
        assert bad.status_code == 201
        bad_base = f"/api/v1/workspaces/{ws}/resources/{bad.json()['data']['id']}"
        candidate = (await c.get(bad_base + "/validation-preview")).json()["data"]
        failed = await c.post(
            bad_base + "/validate",
            json={"revision": candidate["revision"], "sourceHash": candidate["sourceHash"]},
        )
        assert failed.status_code == 202
        await server_compile_once(db, release)
        failed_job = f"/api/v1/workspaces/{ws}/jobs/{failed.json()['data']['id']}"
        failure = (await c.get(failed_job)).json()["data"]
        assert failure["outcome"] == "ERROR" and failure["errorCode"] == "UNKNOWN_ELEMENT"
        assert (
            "issues" not in failure
            and (await c.get(failed_job + "/validation-receipt")).status_code == 409
        )
    finally:
        # At test end, restore the approved inventory bytes the shared fixture originally used; if there was no
        # inventory file, delete the test inventory created by this run.
        if previous is None:
            approved.unlink(missing_ok=True)
        else:
            approved.write_bytes(previous)


async def test_static_fetch_is_scoped_to_attempt_fence_and_version(site):
    from test_lease_mysql import auth, claim_body, queued_browser_jobs

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    foreign = await device(c, await workspace(c, "external"))
    (jid,) = await queued_browser_jobs(c, db, ws, 1)
    vid, rid = str(uuid4()), str(uuid4())
    document = {
        "schemaVersion": "1.0",
        "columns": {"n": "string"},
        "rows": [{"key": "k", "values": {"n": "synthetic-正文"}}],
    }
    asset = {
        "resourceId": rid,
        "versionId": vid,
        "kind": "DATASET",
        "document": document,
        "sha256": sha256(canonical_bytes({"kind": "DATASET", "document": document})).hexdigest(),
    }
    alias = orm_alias(db.settings)

    def freeze_static_source():
        job = JobRow.objects.using(alias).get(business_id=jid)
        case = CaseExecutionRow.objects.using(alias).get(business_id=job.case_execution_id)
        sources = CandidateSources(alias, job.created_by, ws)
        case_content = {
            "kind": "CASE",
            "document": {
                "schemaVersion": "1.0",
                "caseKey": "case",
                "title": "Case",
                "kind": "READ",
                "roleKey": "reader",
                "catalogVersionId": str(uuid4()),
                "steps": [{"id": "published", "action": "goto", "path": "/"}],
            },
        }
        case_asset = {
            **case_content,
            "versionId": case.case_version_id,
            "resourceId": str(uuid4()),
            "sha256": sha256(canonical_bytes(case_content)).hexdigest(),
        }
        source = {
            "schemaVersion": "1.0",
            "workspaceId": ws,
            "engineVersion": "0.1.0",
            "entryCaseVersionIds": [case.case_version_id],
            "assets": [asset, case_asset],
        }
        source["sourceHash"] = asset_source_hash(source)
        case.source_snapshot_hash = sources.store(canonical_bytes(source))
        snapshot = {
            "schemaVersion": "2.0",
            "workspaceId": ws,
            "caseExecutionId": case.business_id,
            "assetSourceHash": source["sourceHash"],
            "datasetVersionId": vid,
            "selectedRow": {
                "versionId": vid,
                "rowKey": "k",
                "rowSha256": sha256(canonical_bytes(document["rows"][0])).hexdigest(),
            },
        }
        display = {
            "schemaVersion": "1.0",
            "cases": [
                {
                    "caseVersionId": case.case_version_id,
                    "caseKey": "case",
                    "title": "Case",
                    "steps": [
                        {
                            "id": "v_" + "a" * 64,
                            "sourceId": "published",
                            "sourcePath": "/assets/0",
                            "action": "goto",
                            "order": 0,
                            "observers": [],
                            "assertions": [],
                        }
                    ],
                }
            ],
        }

        assert not validate_schema("ReportDisplayV1", display)
        file = sources.store(canonical_bytes(display))
        descriptor = {
            "files": [
                {"path": "metadata/report-display.json", "sha256": file},
                {"path": "source/asset-snapshot.json", "sha256": case.source_snapshot_hash},
            ]
        }
        job.manifest_hash = sources.store(
            canonical_bytes(
                {
                    "compiledBundleSha256": sources.store(canonical_bytes(descriptor)),
                    "caseVersionId": case.case_version_id,
                    "engineVersion": "0.1.0",
                }
            )
        )
        job.snapshot_hash = sources.store(canonical_bytes(snapshot))
        job.required_capabilities = {**job.required_capabilities, "connectedDatasets": "2.0"}

        case.save(using=alias, update_fields=["source_snapshot_hash"])
        job.save(
            using=alias, update_fields=["manifest_hash", "snapshot_hash", "required_capabilities"]
        )

    await run_orm_transaction(alias, freeze_static_source, lock_installation=True)
    request = claim_body(d)
    request["capabilities"] = {**request["capabilities"], "connectedDatasets": "2.0"}
    claim = (await c.post("/api/v1/runtime/jobs/claim", json=request, headers=auth(d))).json()[
        "data"
    ]
    path = f"/api/v1/runtime/attempts/{claim['attemptId']}/datasets/static"
    headers = {
        **auth(d),
        "X-VeriQ-Lease-Token": claim["leaseToken"],
        "X-VeriQ-Fencing-Token": str(claim["fencingToken"]),
    }
    selection = {"selection": "DATASET", "versionId": vid}
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    assert (
        await c.post(path.rsplit("/datasets", 1)[0] + "/activate", json=proof, headers=auth(d))
    ).status_code == 200
    base = path.rsplit("/datasets", 1)[0]
    blocked = await c.post(
        base + "/artifact-uploads",
        json={
            **proof,
            "kind": "TRACE",
            "filename": "trace.zip",
            "contentType": "application/octet-stream",
            "sizeBytes": 12,
            "sha256": "1" * 64,
            "sensitivity": "CREDENTIAL_RESTRICTED",
        },
        headers=auth(d),
    )
    assert blocked.status_code == 409 and blocked.json()["code"] == "DATASET_EVIDENCE_FORBIDDEN"
    body = b'{"echo":"synthetic-private-body"}'
    metadata = {
        **proof,
        "kind": "MANIFEST",
        "filename": "completion.json",
        "contentType": "application/octet-stream",
        "sizeBytes": len(body),
        "sha256": sha256(body).hexdigest(),
        "sensitivity": "REDACTED",
    }
    blocked = await c.post(
        base + "/artifact-uploads",
        json={**metadata, "contentType": "synthetic-private-body"},
        headers=auth(d),
    )
    assert blocked.status_code == 409 and blocked.json()["code"] == "DATASET_EVIDENCE_FORBIDDEN"
    allowed = await c.post(base + "/artifact-uploads", json=metadata, headers=auth(d))
    assert allowed.status_code == 201
    upload = allowed.json()["data"]
    blocked = await c.put(
        upload["uploadUrl"] + "?offset=0",
        content=body,
        headers={**headers, "Content-Type": "application/octet-stream"},
    )
    assert blocked.status_code == 409 and blocked.json()["code"] == "DATASET_EVIDENCE_FORBIDDEN"

    retained = await AttemptUploadRow.objects.using(orm_alias(db.settings)).aget(
        business_id=upload["artifactId"]
    )
    assert not retained.complete and retained.content == b""
    unsafe = {
        "schemaVersion": "1.0",
        "sequence": 1,
        "attemptId": claim["attemptId"],
        "timestamp": claim["serverTime"],
        "type": "ASSERTION_RESULT",
        "stepId": "example",
        "assertionId": "echo",
        "payload": {
            "status": "FAILED",
            "severity": "BLOCK",
            "expectedSource": "published",
            "expected": None,
            "actual": {"present": True, "value": "synthetic-private-body"},
            "durationMs": 1,
        },
    }
    blocked = await c.post(base + "/events", json={**proof, "events": [unsafe]}, headers=auth(d))
    assert blocked.status_code == 409 and blocked.json()["code"] == "DATASET_EVIDENCE_FORBIDDEN"

    location = {k: v for k, v in unsafe.items() if k not in {"payload", "stepId", "assertionId"}}
    private = "private_echo_marker"
    for fact in [
        {"type": "LOG", "payload": {"level": "ERROR", "message": private}},
        {
            **unsafe,
            "payload": {
                **unsafe["payload"],
                "actual": {"present": False},
                "expectedSource": private,
            },
        },
        {"type": "STEP_STARTED", "stepId": private, "payload": {}},
        {"type": "STEP_STARTED", "stepId": "v_" + "a" * 64, "payload": {}},
        {"type": "CLEANUP_RESULT", "payload": {"cleanupStatus": "FAILED", "errorCode": private}},
    ]:
        blocked = await c.post(
            base + "/events", json={**proof, "events": [{**location, **fact}]}, headers=auth(d)
        )
        assert blocked.status_code == 409 and blocked.json()["code"] == "DATASET_EVIDENCE_FORBIDDEN"
    assert (
        not await AttemptEventRow.objects.using(orm_alias(db.settings))
        .filter(
            attempt_id=claim["attemptId"],
            sequence=1,
        )
        .aexists()
    )
    response = await c.post(path, json=selection, headers=headers)
    assert response.status_code == 200, response.text
    assert response.content == canonical_bytes(document)
    row = await c.post(
        path, json={"selection": "ROW", "versionId": vid, "rowKey": "k"}, headers=headers
    )
    assert row.content == canonical_bytes(document["rows"][0])
    for args in [
        {**selection, "versionId": str(uuid4())},
        {"selection": "VALIDATION_SOURCE"},
        {"selection": "ROW", "versionId": vid, "rowKey": "different"},
    ]:
        assert (await c.post(path, json=args, headers=headers)).status_code == 403
    assert (
        await c.post(path, json=selection, headers={**headers, **auth(foreign)})
    ).status_code == 403
    stale = {**headers, "X-VeriQ-Fencing-Token": str(claim["fencingToken"] + 1)}
    assert (await c.post(path, json=selection, headers=stale)).status_code == 409
    await c.post(f"/api/v1/workspaces/{ws}/runtimes/{d['runnerId']}/revoke", json={})
    assert (await c.post(path, json=selection, headers=headers)).status_code == 401


@pytest.fixture(name="dataset_wire")
async def _dataset_wire(monkeypatch):
    """A real loopback server records each request by its wire path.

    The test replaces only the deployment target socket and continues to use HTTPX for complete request/response
    exchange.
    """
    from srv.resources.datasets import request

    calls = []
    state = {}

    async def serve(reader, writer):
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            method, target, _ = head.split(b"\r\n", 1)[0].split()
            assert method == b"GET"
            calls.append(target)
            body = json.dumps(state["read"](target)).encode()
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: "
                + str(len(body)).encode()
                + b"\r\n\r\n"
                + body
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    async with await asyncio.start_server(serve, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]

        class Loopback(httpx.AsyncHTTPTransport):
            async def handle_async_request(self, request):
                request.url = request.url.copy_with(scheme="http", host="127.0.0.1", port=port)
                return await super().handle_async_request(request)

        monkeypatch.setattr(request, "open_transport", Loopback)
        yield calls, state


@pytest.mark.parametrize("live", [False, True], ids=["static", "http"])
async def test_legacy_published_dataset_revalidation_uses_frozen_original(
    site, business, dataset_deployment, dataset_wire, live
):
    from test_publish import create, publish
    from test_runs_mysql import environment, published
    from test_lease_mysql import auth, claim_body

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    runtime_url = f"/api/v1/workspaces/{ws}/runtimes/{d['runnerId']}"
    assert (
        await c.put(
            runtime_url + "/grants",
            json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
        )
    ).status_code == 200
    assert (
        await c.put(
            runtime_url + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
        )
    ).status_code == 200
    origin, facts = business
    env = await environment(c, db, ws, origin=origin, identity_path="/identity", token="CAS")
    catalog = await published(
        c,
        db,
        ws,
        "elems",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "e", "locator": {"by": "veriqId", "value": "e"}}],
        },
    )
    marker = "TASK-SCOPED-PRIVATE-ECHO-41873"
    payload = marker + "正文😀" * 8000
    assert len(payload.encode()) > 65536
    expected_row = {
        "key": "first",
        "values": {"label": payload, "lookup": "first", "path": marker},
    }
    dataset = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"label": "string", "lookup": "string", "path": "string"},
            "rows": [json.loads(json.dumps(expected_row))],
        },
    }
    data_path = await create(c, ws, "rows", dataset)
    dataset_version, _, _ = await publish(c, db, data_path)
    document = {
        "schemaVersion": "1.0",
        "caseKey": "frozen",
        "title": "Frozen original",
        "kind": "READ",
        "roleKey": "reader",
        "catalogVersionId": catalog,
        "datasetVersionId": dataset_version["id"],
        "datasetBindings": {"labels": dataset_version["id"]},
        "steps": [
            {
                "id": "go",
                "action": "goto",
                "path": "/verified?echo={{data.path}}",
                "afterAssertions": [
                    {
                        "id": "echo",
                        "type": "url",
                        "source": "page",
                        "operator": "contains",
                        "severity": "BLOCK",
                        "expectedSource": "Published CAST route prefix",
                        "expected": "/verified",
                    },
                    {
                        "id": "url",
                        "type": "url",
                        "source": "page",
                        "operator": "contains",
                        "severity": "BLOCK",
                        "expectedSource": "Published expected route",
                        "datasetExpected": {
                            "op": "field",
                            "alias": "labels",
                            "key": "{{data.lookup}}",
                            "field": "path",
                        },
                    },
                ],
            }
        ],
    }
    editor = await new_member(c, ws, "previous-publisher@example.com", "ADMIN")
    executor_id = await new_member(c, ws, "current-executor@example.com", "EXECUTOR")
    http_calls, wire = dataset_wire
    phase_targets = [b"/items?q=first&q=", b"/items?q=first&q=", b"/items?q=second&q="]
    if live:
        from test_http_datasets import config, connection, REF

        actor = (await c.get("/api/v1/account")).json()["data"]["id"]
        remote = config()
        remote["source"].update(environmentVersionId=env, auth={"kind": "NONE"})
        dataset_deployment[REF] = connection().model_copy(
            update={
                "workspace_id": ws,
                "environment_version_id": env,
                "user_ids": [actor, editor, executor_id],
                "auth_kinds": ["NONE"],
            }
        )
        remote_path = await create(c, ws, "live", {"kind": "DATASET", "document": remote})
        remote_version, _, _ = await publish(c, db, remote_path)
        live_id = remote_version["id"]
        document["datasetBindings"]["remote"] = live_id
        checks = document["steps"][0]["afterAssertions"]
        checks.append(
            {
                **checks[-1],
                "id": "online",
                "datasetExpected": {
                    "op": "field",
                    "alias": "remote",
                    "key": "first",
                    "field": "label",
                    "parameters": {"search": "{{data.lookup}}"},
                },
            }
        )

        primary = checks[-1]

        def sampled(name, key, search):
            return {
                **primary,
                "id": name,
                "datasetExpected": {
                    **primary["datasetExpected"],
                    "key": key,
                    "parameters": {"search": search},
                },
            }

        document["steps"][0]["beforeAssertions"] = [
            sampled("preA", "common", "{{data.lookup}}"),
            sampled("preB", "common", "{{data.lookup}}"),
        ]
        checks.extend(
            [sampled("repeat", "first", "{{data.lookup}}"), sampled("different", "first", "second")]
        )

        def response(target):
            transient = wire.get("mismatch") and target == phase_targets[-1]
            return {
                "items": [
                    {"id": "first", "name": "missing-on-first-attempt" if transient else marker},
                    {"id": "common", "name": ":"},
                    {"id": "unused", "name": payload},
                ]
            }

        wire["read"] = response
    case_path = await create(c, ws, "legacy", {"kind": "CASE", "document": document})
    async with client(c, "previous-publisher@example.com") as publisher:
        version, original_receipt, original = await publish(publisher, db, case_path)
    assert (await c.delete(f"/api/v1/workspaces/{ws}/members/{editor}")).status_code == 200
    updated = {
        **document,
        "title": "Newer draft",
        "steps": [{"id": "bad", "action": "click", "target": "absent"}],
    }
    assert (
        await c.put(
            case_path + "/draft",
            json={"revision": 1, "content": {"kind": "CASE", "document": updated}},
        )
    ).status_code == 200
    dataset["document"]["rows"][0]["values"]["label"] = "CHANGED"
    assert (
        await c.put(data_path + "/draft", json={"revision": 1, "content": dataset})
    ).status_code == 200

    process = await asyncio.create_subprocess_exec(
        "node",
        "tests/e2e/browser/support/prepare-editor-agent.mjs",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    assert process.returncode == 0, stderr.decode()
    release = Path(".superpowers/cache/t11/release").resolve()
    config = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    approved = Path(config["approved_engine_inventory_path"])
    previous = approved.read_bytes() if approved.exists() else None
    profile = Path(tempfile.mkdtemp(prefix="vq5-", dir="/tmp")).resolve(strict=True)
    try:
        approved.write_bytes((release / "inventory.json").read_bytes())
        generated_url = case_path + f"/versions/{version['id']}/compiled-source"
        assert (await c.get(generated_url)).status_code == 409
        selection = {
            "caseVersionIds": [version["id"]],
            "environmentVersionId": env,
            "roleKeys": ["reader"],
            "browsers": ["chromium"],
            "runtimeIds": [d["runnerId"]],
        }
        alias = orm_alias(db.settings)

        def mismatch_compiled_sidecar():
            frozen_receipt = ValidationReceiptRow.objects.using(alias).get(
                business_id=original_receipt
            )
            original_bundle = frozen_receipt.compiled_bundle_sha256
            sources = CandidateSources(alias, frozen_receipt.created_by, ws)
            descriptor = sources.frozen(original_bundle)
            member = next(
                file for file in descriptor["files"] if file["path"] == "source/asset-snapshot.json"
            )
            wrong = next(file for file in descriptor["files"] if file["path"] == "entry.ts")
            member.update(sha256=wrong["sha256"], sizeBytes=wrong["sizeBytes"])
            frozen_receipt.compiled_bundle_sha256 = sources.store(canonical_bytes(descriptor))
            frozen_receipt.save(using=alias, update_fields=["compiled_bundle_sha256"])
            return original_bundle

        original_bundle = await run_orm_transaction(
            alias, mismatch_compiled_sidecar, lock_installation=True
        )
        async with client(c, "current-executor@example.com") as executor:
            endpoint = f"/api/v1/workspaces/{ws}/runs"
            mismatch = await executor.post(
                endpoint, headers={"Idempotency-Key": str(uuid4())}, json=selection
            )
            assert (
                mismatch.status_code == 409
                and mismatch.json()["code"] == "COMPILED_PROVENANCE_REQUIRED"
            )
            assert not list(profile.iterdir())
            assert (
                await ValidationReceiptRow.objects.using(alias)
                .filter(business_id=original_receipt)
                .aupdate(
                    compiled_bundle_sha256=original_bundle,
                )
                == 1
            )
            rsp = await executor.post(
                endpoint, headers={"Idempotency-Key": str(uuid4())}, json=selection
            )
        assert rsp.status_code == 202, rsp.text
        run_id = rsp.json()["data"]["id"]
        alias = orm_alias(db.settings)

        def enable_connected_engine():
            job = JobRow.objects.using(alias).get(run_id=run_id)
            old_receipt = ValidationReceiptRow.objects.using(alias).get(
                business_id=original_receipt
            )
            runtimes = RuntimeRow.objects.using(alias).filter(business_id=d["runnerId"])
            runtime = runtimes.get()
            runtimes.update(capabilities={**runtime.capabilities, "connectedDatasets": "2.0"})
            return (
                job.required_capabilities["validationJobId"],
                job.business_id,
                old_receipt.compiled_bundle_sha256,
            )

        migration_id, test_id, old_bundle = await run_orm_transaction(
            alias, enable_connected_engine, lock_installation=True
        )
        assert (
            await c.post("/api/v1/runtime/jobs/claim", headers=auth(d), json=claim_body(d))
        ).status_code == 204
        claim_request = claim_body(d)
        claim_request["capabilities"] = {
            **claim_request["capabilities"],
            "connectedDatasets": "2.0",
        }
        if live:
            old_static = await c.post(
                "/api/v1/runtime/jobs/claim", headers=auth(d), json=claim_request
            )
            assert old_static.status_code == 204
            claim_request.update(clientRequestId=str(uuid4()))
            claim_request["capabilities"]["httpDatasets"] = "1.0"
        assert (
            await c.post("/api/v1/runtime/jobs/claim", headers=auth(d), json=claim_request)
        ).status_code == 204
        claim_request["clientRequestId"] = str(uuid4())
        (profile / "agent").mkdir(mode=0o700)
        (profile / "agent/claim-request.json").write_text(json.dumps(claim_request))
        (profile / "device.json").write_text(
            json.dumps({"server": str(c.base_url).rstrip("/"), **d})
        )
        os.chmod(profile / "device.json", 0o600)

        # The existing historical report store shares the profile with the connected Agent; after the real CLI
        # creates the database, record its logical content, covering WAL/SQLite data checks.
        history = await asyncio.create_subprocess_exec(
            "node",
            "--import",
            "tsx",
            "src/cli.ts",
            "--config-dir",
            str(profile),
            "results",
            "history",
            "--workspace",
            ws,
            cwd="runtime",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        output, errors = await history.communicate()
        assert history.returncode == 0 and json.loads(output) == [], errors.decode()
        import sqlite3

        history_path = profile / "offline/veriq.sqlite"
        with sqlite3.connect(history_path.as_uri() + "?mode=ro", uri=True) as historical:
            history_before = list(historical.iterdump())

        scratch_parent = profile / "scratch"
        scratch_parent.mkdir(mode=0o700)

        browser_executable = await runtime_browser_executable()

        async def launch(*args):
            return await asyncio.create_subprocess_exec(
                "node",
                "--import",
                "tsx",
                "tests/support/run-connected-attempt.ts",
                str(profile),
                str(release),
                browser_executable,
                *args,
                env={**os.environ, "TMPDIR": str(scratch_parent)},
                cwd="runtime",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

        async def finish(child):
            _, err = await child.communicate()
            assert child.returncode == 0, err.decode()

        await server_compile_once(db, release)
        migrated = await JobRow.objects.using(alias).aget(business_id=migration_id)
        assert migrated.outcome == "PASSED", (migrated.state, migrated.outcome)
        assert migrated.active_attempt_id is None
        assert not await AttemptRow.objects.using(alias).filter(job_id=migration_id).aexists()
        receipts = ValidationReceiptRow.objects.using(alias)
        new_receipt = await receipts.aget(job_id=migration_id)
        assert (
            new_receipt.source_hash == original["sourceHash"]
            and new_receipt.compiled_bundle_sha256 != old_bundle
        )
        assert new_receipt.server_compilation_id == migrated.server_compilation_id
        assert (
            await ResourceVersionRow.objects.using(alias).aget(business_id=version["id"])
        ).receipt_id == original_receipt
        assert (
            await receipts.aget(business_id=original_receipt)
        ).compiled_bundle_sha256 == old_bundle
        view = await c.get(generated_url)
        assert view.status_code == 200, view.text
        assert view.json()["data"]["descriptorSha256"] == new_receipt.compiled_bundle_sha256
        await finish(await launch())
        test_job = await JobRow.objects.using(alias).aget(business_id=test_id)
        assert (test_job.state, test_job.outcome) == ("FINISHED", "PASSED"), (
            test_job.state,
            test_job.wait_reason,
            test_job.outcome,
        )
        attempt = await AttemptRow.objects.using(alias).aget(job_id=test_id)
        events = [
            document
            async for document in AttemptEventRow.objects.using(alias)
            .filter(attempt_id=attempt.business_id)
            .order_by("sequence")
            .values_list("document", flat=True)
        ]
        uploads = [
            metadata
            async for metadata in AttemptUploadRow.objects.using(alias)
            .filter(attempt_id=attempt.business_id)
            .values_list("metadata_json", flat=True)
        ]
        assert marker not in json.dumps(events)
        assert {entry["kind"] for entry in uploads} == {"MANIFEST"}
        assertions = [event for event in events if event["type"] == "ASSERTION_RESULT"]
        assert len(assertions) == (7 if live else 2) and all(
            event["payload"]["status"] == "PASSED" for event in assertions
        )
        assert all(event["payload"]["actual"] == {"present": False} for event in assertions)
        static = [e for e in assertions if "sample" not in e["payload"]]
        assert len(static) == 2
        assert static[0]["payload"]["expectedSource"] == "CASE"
        assert all("Published CAST" not in json.dumps(event) for event in assertions)
        assert dataset_version["id"] in static[1]["payload"]["expectedSource"]
        if live:
            assert http_calls == phase_targets
            remote_payload = assertions[-1]["payload"]
            assert remote_payload["expectedSource"] == "DATASET:" + live_id
            assert remote_payload["sample"]["sourceVersionId"] == live_id
            assert set(remote_payload["sample"]) == {"sourceVersionId", "fetchedAt"}
            times = [
                e["payload"]["sample"]["fetchedAt"] for e in assertions if "sample" in e["payload"]
            ]
            assert len(times) == 5 and times[0] == times[1] and times[2] == times[3]
            history = await c.get(f"/api/v1/workspaces/{ws}/attempts/{attempt.business_id}/history")
            assert history.status_code == 200, history.text
            reported = history.json()["data"]
            normalized = next(
                e
                for e in reported["items"]
                if e.get("assertionId") == assertions[-1]["assertionId"]
            )
            assert normalized["payload"]["sample"] == remote_payload["sample"]
            assert marker not in json.dumps(reported)
        assert facts["echo"] == marker
        # The same execution subject later runs the same published version again; it should reuse the already
        # successful independent validation without rewriting the receipt or duplicating the validation job.
        async with client(c, "current-executor@example.com") as executor:
            rerun = await executor.post(
                endpoint,
                headers={"Idempotency-Key": str(uuid4())},
                json={**selection, "maxRetries": 1 if live else 0},
            )
            assert rerun.status_code == 202, rerun.text
        queued = await JobRow.objects.using(alias).aget(run_id=rerun.json()["data"]["id"])
        assert queued.required_capabilities["validationJobId"] == migration_id
        work_root = profile / "agent/work"
        assert {entry.name for entry in work_root.iterdir()} == {attempt.business_id}
        testdir = work_root / attempt.business_id
        assert (testdir / "completion.json").is_file()
        for file in profile.rglob("*"):
            if file.is_file() and not file.is_symlink():
                assert marker.encode() not in file.read_bytes(), file
        selected = json.loads((testdir / "execution.json").read_bytes())["selectedRow"]
        assert selected["rowSha256"] == sha256(canonical_bytes(expected_row)).hexdigest()

        def inspect_files(directory):
            # A running browser may atomically replace a single temporary file; ignore only names that disappeared
            # during the check and do not follow links created by the browser process.
            for item in directory.rglob("*"):
                try:
                    if item.is_file() and not item.is_symlink():
                        content = item.read_bytes()
                        for encoding in ("utf-8", "utf-16le"):
                            assert marker.encode(encoding) not in content, item
                except FileNotFoundError:
                    continue

        # After the target page receives frozen values, observe real business failure, heartbeat cancellation,
        # and a host SIGKILL respectively; the last obtains native stop proof from a new process.
        if live:
            wire["mismatch"] = True
        else:
            facts["echo_mode"] = "fail"
        await finish(await launch())
        failed = await AttemptRow.objects.using(alias).aget(job_id=queued.business_id)
        assert failed.outcome == "FAILED", failed.facts
        failed_facts = [
            document
            async for document in AttemptEventRow.objects.using(alias)
            .filter(attempt_id=failed.business_id)
            .order_by("sequence")
            .values_list("document", flat=True)
        ]
        assert marker not in json.dumps(failed_facts)
        assert any(
            e["type"] == "ASSERTION_RESULT"
            and e["payload"]["status"] == "FAILED"
            and e["payload"]["errorCode"] == "ASSERTION_FAILED"
            for e in failed_facts
        )
        if live:
            assert http_calls == phase_targets * 2
            waiting = await JobRow.objects.using(alias).aget(business_id=queued.business_id)
            assert waiting.state == "QUEUED", failed.facts
            wire["mismatch"] = False
            await finish(await launch())
            attempts = [
                row
                async for row in AttemptRow.objects.using(alias)
                .filter(job_id=queued.business_id)
                .order_by("attempt_no")
            ]
            assert [(attempt.attempt_no, attempt.outcome) for attempt in attempts] == [
                (1, "FAILED"),
                (2, "PASSED"),
            ]
            assert attempts[0].business_id != attempts[1].business_id
            assert http_calls == phase_targets * 3
        for end in ["cancel", "crash"]:
            facts["echo_mode"] = "hold"
            facts["echo_observed"].clear()
            facts["echo_release"].clear()
            async with client(c, "current-executor@example.com") as executor:
                new = await executor.post(
                    endpoint, headers={"Idempotency-Key": str(uuid4())}, json=selection
                )
            assert new.status_code == 202, new.text
            rid = new.json()["data"]["id"]
            agent = await launch()
            try:
                await asyncio.wait_for(facts["echo_observed"].wait(), 60)
                active_job = await JobRow.objects.using(alias).aget(run_id=rid)
                active_id = active_job.active_attempt_id
                active_journal = json.loads(
                    (profile / "agent/attempts" / (active_id + ".json")).read_bytes()
                )
                scratch = scratch_parent / active_journal["allocation"]["temporaryName"]
                assert scratch.is_dir()
                await asyncio.to_thread(inspect_files, scratch)
                await asyncio.to_thread(inspect_files, profile)
                if end == "cancel":
                    # Use a valid device, the current fence, and the same real compilation assertion, replacing only
                    # the source. Both forgeries must be rejected before writing.
                    active = await AttemptRow.objects.using(alias).aget(business_id=active_id)
                    sequence = active.last_sequence + 1
                    confirmed = assertions[-1]
                    for name in [marker, assertions[0]["payload"]["expectedSource"]]:
                        forged = {
                            **confirmed,
                            "attemptId": active_id,
                            "sequence": sequence,
                            "payload": {**confirmed["payload"], "expectedSource": name},
                        }
                        proof = {
                            key: active_journal["claim"][key]
                            for key in ["leaseToken", "fencingToken"]
                        }
                        rejected = await c.post(
                            f"/api/v1/runtime/attempts/{active_id}/events",
                            json={**proof, "events": [forged]},
                            headers=auth(json.loads((profile / "device.json").read_bytes())),
                        )
                        assert rejected.status_code == 409
                        assert rejected.json()["code"] == "DATASET_EVIDENCE_FORBIDDEN"
                    response = await c.post(
                        endpoint + "/" + rid + "/cancel", json={"reason": "Privacy test"}
                    )
                    assert response.status_code == 200, response.text
                    await asyncio.wait_for(finish(agent), 50)
                else:
                    agent.kill()
                    await agent.wait()
                    assert agent.returncode == -9
                    await finish(await launch("recover"))
            finally:
                facts["echo_release"].set()
                if agent.returncode is None:
                    agent.kill()
                    await agent.wait()
            job = await JobRow.objects.using(alias).aget(run_id=rid)
            attempt = await AttemptRow.objects.using(alias).aget(job_id=job.business_id)
            if end == "cancel":
                assert attempt.outcome == "CANCELLED", attempt.facts
            retained = [
                document
                async for document in AttemptEventRow.objects.using(alias)
                .filter(attempt_id=attempt.business_id)
                .order_by("sequence")
                .values_list("document", flat=True)
            ]
            assert marker not in json.dumps(retained)
            name = attempt.business_id + ".json"
            active_path = profile / "agent/attempts" / name
            settled_path = profile / "agent/settled-attempts" / name
            pending_path = profile / "agent/claim-request.json"
            if end == "cancel":
                journal = json.loads(settled_path.read_bytes())
                assert not active_path.exists() and not pending_path.exists()
            else:
                journal = json.loads(active_path.read_bytes())
                assert not settled_path.exists()
                assert (
                    json.loads(pending_path.read_bytes())["clientRequestId"]
                    == journal["claimRequestId"]
                )
            assert journal["claim"]["attemptId"] == attempt.business_id
            assert journal["stop"]["processStopScope"] == "FULL_DESCENDANT_TREE"
            scratch = scratch_parent / journal["allocation"]["temporaryName"]
            work = Path(journal["work"])
            for allocated in (scratch, work):
                assert (allocated / ".veriq-owner").read_text(encoding="utf-8") == journal[
                    "allocation"
                ]["owner"]
            await asyncio.to_thread(inspect_files, scratch)
            assert (work / "node_modules").is_dir()
            assert not (scratch / ".veriq-retirement-inventory").exists()
            assert not (work / "node_modules/.veriq-retired").exists()
            assert journal["dataCleanup"] == "OWNERSHIP_UNCONFIRMED"
        for file in profile.rglob("*"):
            if file.is_file() and not file.is_symlink():
                assert marker.encode() not in file.read_bytes(), file
        with sqlite3.connect(history_path.as_uri() + "?mode=ro", uri=True) as historical:
            history_after = list(historical.iterdump())
            assert history_before == history_after
            assert marker not in "\n".join(history_after)
    finally:
        shutil.rmtree(profile)
        if previous is None:
            approved.unlink(missing_ok=True)
        else:
            approved.write_bytes(previous)


async def test_mvp_exposes_connected_runtime_only(site):
    c, _db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}"
    for path in ("bundles", "result-imports", "result-import-uploads"):
        response = await c.post(base + "/" + path, json={})
        assert response.status_code == (405 if path == "bundles" else 404), (
            path,
            response.status_code,
        )
    assert (await c.get(base + "/runtimes")).status_code == 200


def test_protected_occurrences_expand_only_frozen_case_and_resolve_parameter_provenance():
    from srv.resources.datasets.services.connected_datasets import protected_occurrences

    def wire(path: str) -> str:
        return "v_" + sha256(path.encode("utf8")).hexdigest()

    tree = {
        "assets": [
            {"versionId": "dataset", "kind": "DATASET", "document": {"fields": {"value": {}}}},
            {
                "versionId": "case",
                "kind": "CASE",
                "document": {
                    "steps": [
                        {
                            "action": "callFlow",
                            "versionId": "flow",
                            "parameters": {"value": "literal", "fromMatrix": "{{data.value}}"},
                        }
                    ]
                },
            },
            {
                "versionId": "flow",
                "kind": "FLOW",
                "document": {
                    "steps": [
                        {
                            "action": "goto",
                            "observers": [{"id": "realObserver"}],
                            "afterAssertions": [
                                {
                                    "type": "template",
                                    "versionId": "template",
                                    "severity": "WARN",
                                    "parameters": {"carried": "{{data.fromMatrix}}"},
                                }
                            ],
                        }
                    ]
                },
            },
            {
                "versionId": "template",
                "kind": "ASSERTION_TEMPLATE",
                "document": {
                    "assertions": [
                        {"type": "url", "severity": "BLOCK", "expected": "{{data.value}}"},
                        {"type": "url", "severity": "BLOCK", "expected": "{{data.carried}}"},
                        {"type": "url", "severity": "BLOCK", "datasetExpected": {"alias": "named"}},
                        {
                            "type": "responseSchema",
                            "severity": "BLOCK",
                            "expected": {"const": "{{data.carried}}"},
                        },
                    ]
                },
            },
            {"versionId": "other", "kind": "CASE", "document": {"steps": [{"action": "goto"}]}},
        ]
    }
    steps, sources = protected_occurrences(
        tree, "case", {"datasetVersionId": "dataset", "datasetBindings": {"named": "named-version"}}
    )
    root = "/assets/1/document/steps/0"
    nested = root + "/flow/0"
    assert steps == {wire(root): set(), wire(nested): {"realObserver"}}
    assert [
        sources[wire(nested), wire(nested + f"/afterAssertions/0/template/{i}")] for i in range(4)
    ] == [
        ("CASE", "WARN"),
        ("DATASET:dataset", "WARN"),
        ("DATASET:named-version", "WARN"),
        ("CASE", "WARN"),
    ]


async def test_http_dataset_rechecks_access_before_delivery(dataset_deployment, site, monkeypatch):
    """Revoke real credentials after an independent loopback upstream receives a request.

    Proving revalidation before delivery while verifying unbound versions and old fences send no request.
    """
    from test_http_datasets import REF, config, connection
    from test_lease_mysql import auth, claim_body
    from test_runs_mysql import environment, published
    from test_publish import create, queue, completed
    from srv.resources.datasets.services.connected_datasets import project_protected_event_context
    from srv.resources.datasets import request

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    actor = (await c.get("/api/v1/account")).json()["data"]["id"]
    cred = f"/api/v1/workspaces/{ws}/credentials"
    secret = await c.post(
        cred,
        json={
            "secretRef": "catalog",
            "value": {"value": "synthetic-key"},
            "allowedIdentityIds": ["dataset-reader"],
        },
    )
    assert secret.status_code == 201
    key = secret.json()["data"]["versionId"]
    env = await environment(c, db, ws)
    deployment = connection()
    dataset_deployment[REF] = deployment.model_copy(
        update={
            "workspace_id": ws,
            "environment_version_id": env,
            "user_ids": [actor],
            "credentials": {
                "catalog": deployment.credentials["catalog"].model_copy(update={"version_id": key})
            },
        }
    )
    doc = config()
    doc["source"]["environmentVersionId"] = env
    doc["source"]["auth"]["secretVersionId"] = key
    doc["source"]["pagination"] = {
        "kind": "PAGE",
        "parameter": "page",
        "next": "/more",
        "maxPages": 1,
    }
    versions = [await published(c, db, ws, name, "DATASET", doc) for name in ("named", "other")]
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "label", "locator": {"by": "veriqId", "value": "label"}}],
        },
    )
    cases = []
    for name, value in zip(("named", "other"), versions):
        checks = [
            {
                "id": level.lower(),
                "type": "url",
                "operator": "contains",
                "source": "page",
                "expectedSource": "catalog",
                "severity": level,
                "datasetExpected": {
                    "op": "field",
                    "alias": name,
                    "key": "one",
                    "field": "label",
                    "parameters": {"search": "one"},
                },
            }
            for level in ("WARN", "BLOCK")
        ]
        cases.append(
            await published(
                c,
                db,
                ws,
                name + "Case",
                "CASE",
                {
                    "schemaVersion": "1.0",
                    "caseKey": name,
                    "title": name,
                    "kind": "READ",
                    "roleKey": "reader",
                    "catalogVersionId": catalog,
                    "datasetBindings": {name: value},
                    "steps": [
                        {"id": "home", "action": "goto", "path": "/", "afterAssertions": checks}
                    ],
                },
            )
        )
    suite = await create(
        c,
        ws,
        "suite",
        {
            "kind": "SUITE",
            "document": {"schemaVersion": "1.0", "cases": [{"versionId": case} for case in cases]},
        },
    )
    preview, validate = await queue(c, suite)
    receipt, _ = await completed(db, validate["id"], connected=True)
    pub = await c.post(
        suite + "/publish", json={"revision": preview["revision"], "validationReceiptId": receipt}
    )
    assert pub.status_code == 201, pub.text
    selection = {
        "suiteVersionId": pub.json()["data"]["id"],
        "environmentVersionId": env,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [d["runnerId"]],
    }
    submit = await c.post(
        f"/api/v1/workspaces/{ws}/runs", headers={"Idempotency-Key": str(uuid4())}, json=selection
    )
    assert submit.status_code == 202, submit.text
    body = claim_body(d)
    body["capabilities"] = {**body["capabilities"], "connectedDatasets": "2.0"}
    old = await c.post("/api/v1/runtime/jobs/claim", json=body, headers=auth(d))
    assert old.status_code == 204
    body = {
        **body,
        "clientRequestId": str(uuid4()),
        "capabilities": {**body["capabilities"], "httpDatasets": "1.0"},
    }
    claimed = await c.post("/api/v1/runtime/jobs/claim", json=body, headers=auth(d))
    assert claimed.status_code == 200, claimed.text
    claim = claimed.json()["data"]
    jid = claim["jobId"]
    alias = orm_alias(db.settings)

    def projected_context():
        job = JobRow.objects.using(alias).get(business_id=jid)
        attempt = AttemptRow.objects.using(alias).get(business_id=claim["attemptId"])
        sources = CandidateSources(alias, job.created_by, ws)
        case = sources.case(job)
        assert case is not None
        return project_protected_event_context(
            sources.frozen(attempt.snapshot_hash),
            sources.frozen(attempt.manifest_hash),
            source=sources.frozen(case.source_snapshot_hash),
            workspace_id=ws,
            case_version_id=case.case_version_id,
        )

    ctx = await run_orm_connection(alias, projected_context)
    vid = next(iter(ctx["httpAssertions"].values()))
    other = next(version for version in versions if version != vid)
    base = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    headers = {
        **auth(d),
        "X-VeriQ-Lease-Token": claim["leaseToken"],
        "X-VeriQ-Fencing-Token": str(claim["fencingToken"]),
    }
    activated = await c.post(
        base + "/activate",
        headers=auth(d),
        json={k: claim[k] for k in ["fencingToken", "leaseToken"]},
    )
    assert activated.status_code == 200, activated.text
    calls = []
    started, release = asyncio.Event(), asyncio.Event()
    disconnected = asyncio.Event()
    mode = "empty"

    async def upstream(reader, writer):
        wire = await reader.readuntil(b"\r\n\r\n")
        calls.append(wire.split(b"\r\n", 1)[0])
        assert b"x-signature:" in wire.lower()
        if mode in {"timeout", "abandon"}:
            if mode == "abandon":
                started.set()
            await reader.read(1)
            disconnected.set()
            writer.close()
            await writer.wait_closed()
            return
        if mode == "revoke":
            started.set()
            await release.wait()
        payload = json.dumps({"items": [], "more": mode == "partial"}).encode()
        status = b"401 Unauthorized" if mode == "reject" else b"200 OK"
        writer.write(
            b"HTTP/1.1 "
            + status
            + b"\r\nContent-Type: application/json\r\nContent-Length: "
            + str(len(payload)).encode()
            + b"\r\nConnection: close\r\n\r\n"
            + payload
        )
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    proof = {k: claim[k] for k in ("leaseToken", "fencingToken")}
    deadline_events = [
        {
            "schemaVersion": "1.0",
            "sequence": seq,
            "attemptId": claim["attemptId"],
            "timestamp": claim["serverTime"],
            "type": "ASSERTION_RESULT",
            "stepId": step,
            "assertionId": assertion,
            "payload": {
                "expectedSource": "PROTECTED_CASE",
                "status": "ERROR",
                "severity": ctx["sources"][step, assertion][1],
                "errorCode": "BUSINESS_TIMEOUT",
                "durationMs": 0,
                "expected": None,
                "actual": {"present": False},
            },
        }
        for seq, (step, assertion) in enumerate(ctx["httpAssertions"], 1)
    ]
    assert {e["payload"]["severity"] for e in deadline_events} == {"WARN", "BLOCK"}
    events_url = base + "/events"
    for event in deadline_events:
        severity = event["payload"]["severity"]
        for status in ("PASSED", "WARN" if severity == "WARN" else "FAILED"):
            invalid = {**event, "sequence": 1, "payload": {**event["payload"], "status": status}}
            rejected = await c.post(
                events_url, headers=auth(d), json={**proof, "events": [invalid]}
            )
            assert (
                rejected.status_code == 409
                and rejected.json()["code"] == "DATASET_EVIDENCE_FORBIDDEN"
            )
    accepted = await c.post(events_url, headers=auth(d), json={**proof, "events": deadline_events})
    assert accepted.status_code == 200, accepted.text

    async with await asyncio.start_server(upstream, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]

        class Loopback(httpx.AsyncHTTPTransport):
            async def handle_async_request(self, request):
                request.url = request.url.copy_with(scheme="http", host="127.0.0.1", port=port)
                return await super().handle_async_request(request)

        monkeypatch.setattr(request, "open_transport", Loopback)

        async def fetch(version=vid, proof_headers=None):
            return await c.post(
                base + "/datasets/http",
                headers=proof_headers or headers,
                json={"versionId": version, "parameters": {"search": "one"}},
            )

        assert (await fetch(other)).status_code == 403
        assert (
            await fetch(proof_headers={**headers, "X-VeriQ-Fencing-Token": "999"})
        ).status_code == 409
        assert calls == []
        empty = await fetch()
        assert empty.status_code == 200, empty.text
        assert empty.json()["rows"] == [] and empty.json()["sourceVersionId"] == vid
        assert empty.headers["cache-control"] == "no-store"
        for mode, code in [
            ("reject", "DATASET_UPSTREAM_REJECTED"),
            ("partial", "DATASET_PAGINATION_INCOMPLETE"),
            ("timeout", "DATASET_REQUEST_TIMEOUT"),
        ]:
            assert (await fetch()).json()["code"] == code
        mode = "abandon"
        started.clear()
        disconnected.clear()
        pending = asyncio.create_task(fetch())
        await asyncio.wait_for(started.wait(), 2)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        await asyncio.wait_for(disconnected.wait(), 1.5)
        started.clear()
        # Re-read using the actual plan binding and service token. The creator is still permitted to use this
        # connection but cannot substitute for the service account's own explicit authorization.
        from srv.core.clock import now

        plan = str(uuid4())
        attributed = f"USER:{actor}"
        await ExecutionPlanRow.objects.using(alias).acreate(
            business_id=plan,
            workspace_id=ws,
            name="Sample",
            initiator_user_id=actor,
            created_by=attributed,
            updated_by=attributed,
            created_at=now(),
            selection={"runtimeIds": [d["runnerId"]]},
            revision=1,
            next_sequence=2,
            archived=False,
        )
        acc = await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Sample account"}
        )
        assert acc.status_code == 201
        account = acc.json()["data"]["id"]
        token = await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account}/tokens",
            json={"purpose": "EXECUTION", "operations": ["trigger"], "planIds": [plan]},
        )
        assert token.status_code == 201
        token_id = token.json()["data"]["id"]
        shared = await c.put(
            f"/api/v1/workspaces/{ws}/runtimes/{d['runnerId']}/grants",
            json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
        )
        assert shared.status_code == 200
        alias = orm_alias(db.settings)

        def bind_source_scope():
            job = JobRow.objects.using(alias).get(business_id=jid)
            assert (
                RunRow.objects.using(alias)
                .filter(business_id=job.run_id)
                .update(
                    plan_id=plan,
                    has_plan_id=True,
                    plan_revision=1,
                    has_plan_revision=True,
                    plan_sequence=1,
                    has_plan_sequence=True,
                    requester_service_token_id=token_id,
                    has_requester_service_token_id=True,
                )
                == 1
            )
            assert (
                JobRow.objects.using(alias)
                .filter(pk=job.pk)
                .update(
                    requester_service_token_id=token_id,
                    has_requester_service_token_id=True,
                )
                == 1
            )

        await run_orm_transaction(alias, bind_source_scope, lock_installation=True)
        mode = "empty"
        assert (await fetch()).status_code == 422 and len(calls) == 5
        dataset_deployment[REF] = dataset_deployment[REF].model_copy(
            update={"service_account_ids": [account]}
        )
        assert (await fetch()).status_code == 200 and len(calls) == 6
        mode = "revoke"
        pending = asyncio.create_task(fetch())
        try:
            await asyncio.wait_for(started.wait(), 5)
            revoked = await c.post(f"{cred}/catalog/versions/{key}/revoke", json={})
            assert revoked.status_code == 200
        finally:
            release.set()
        refused = await pending
        assert (
            refused.status_code == 422
            and refused.json()["code"] == "DATASET_CONNECTION_UNAVAILABLE"
        )
        assert (await fetch()).status_code == 422 and len(calls) == 7


def test_protected_sample_is_accepted_only_for_the_frozen_http_assertion():
    """Simulate independent frozen origins for the static and remote assertions in the same CASE.

    A correct fence cannot attach legal sample metadata to another source.
    """
    from srv.resources.datasets.services.connected_datasets import protected_event

    vid = "00000000-0000-4000-8000-000000000001"
    sample = {"sourceVersionId": vid, "fetchedAt": "2026-01-02T01:02:03.000Z"}
    ctx = {
        "steps": {"s": set()},
        "sources": {("s", "http"): ("DATASET:" + vid, "BLOCK"), ("s", "static"): ("CASE", "BLOCK")},
        "httpAssertions": {("s", "http"): vid},
    }
    payload = {
        "status": "PASSED",
        "severity": "BLOCK",
        "expectedSource": "PROTECTED_CASE",
        "expected": None,
        "actual": {"present": False},
        "durationMs": 1,
    }

    def accepted(assertion, **extra):
        return protected_event(
            ctx,
            {
                "type": "ASSERTION_RESULT",
                "stepId": "s",
                "assertionId": assertion,
                "payload": {**payload, **extra},
            },
        )

    assert accepted("http", sample=sample)
    assert not accepted("static", sample=sample)
    assert not accepted("http", sample={**sample, "sourceVersionId": "other"})
    assert not accepted("http")
    assert accepted("http", status="ERROR")
    assert not accepted("http", sample=sample, status="SKIPPED")


def test_old_http_projection_requires_live_capability_even_when_source_digest_matches():
    """An identical projection digest still does not prove the scheduler supports online data.

    Retain the revalidation condition jointly determined by current capability and the frozen source.
    """
    from test_http_datasets import config
    from srv.resources.datasets.services.connected_datasets import (
        checksum,
        project_source,
        required_revalidation,
    )

    asset = {
        "kind": "DATASET",
        "document": config(),
        "versionId": "source",
        "resourceId": "dataset",
        "sha256": "a" * 64,
    }
    source = {"schemaVersion": "1.0", "assets": [asset]}
    member = {"path": "source/asset-snapshot.json", "sha256": checksum(project_source(source))}
    assert required_revalidation(source, {"files": [member]}, {"connectedDatasets": "2.0"}) == {
        "httpDatasets": "1.0"
    }


@pytest.fixture(name="historical_http_case")
async def _historical_http_case(site, dataset_deployment):
    """Share the normally created environment, HTTP data version, case draft, and trusted device.

    Each test scenario generates the old receipt and new projection separately.
    """
    from test_http_datasets import REF, config, connection
    from test_publish import create
    from test_runs_mysql import environment, published

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    shared = await c.put(
        f"/api/v1/workspaces/{ws}/runtimes/{d['runnerId']}/grants",
        json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
    )
    assert shared.status_code == 200, shared.text
    trust = await c.put(
        f"/api/v1/workspaces/{ws}/runtimes/{d['runnerId']}/trust",
        json={"trustStatus": "MANAGED", "allowCredentialDelivery": True},
    )
    assert trust.status_code == 200, trust.text
    actor = (await c.get("/api/v1/account")).json()["data"]["id"]
    env = await environment(c, db, ws)
    remote = config()
    remote["source"].update(environmentVersionId=env, auth={"kind": "NONE"})
    dataset_deployment[REF] = connection().model_copy(
        update={
            "workspace_id": ws,
            "environment_version_id": env,
            "user_ids": [actor],
            "auth_kinds": ["NONE"],
        }
    )
    vid = await published(c, db, ws, "remote", "DATASET", remote)
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "name", "locator": {"by": "veriqId", "value": "name"}}],
        },
    )
    path = await create(
        c,
        ws,
        "case",
        {
            "kind": "CASE",
            "document": {
                "schemaVersion": "1.0",
                "caseKey": "case",
                "title": "Frozen",
                "kind": "READ",
                "roleKey": "reader",
                "catalogVersionId": catalog,
                "datasetBindings": {"remote": vid},
                "steps": [{"id": "home", "action": "goto", "path": "/"}],
            },
        },
    )
    return ws, d, env, path


@pytest.fixture
def approved_http_revalidation_inventory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Install synthetic inventory where both components support networking only for the pure-service positive case.

    Claiming new revalidation; legacy projection receipts and other tests keep the original fixture.
    """
    path = tmp_path / "approved-http-revalidation.json"
    _write_inventory(
        path,
        {
            "compilerConnectedDatasets": "2.0",
            "runnerSdkConnectedDatasets": "2.0",
            "compilerHttpDatasets": "1.0",
            "runnerSdkHttpDatasets": "1.0",
        },
    )
    monkeypatch.setattr(
        Settings, "__init__", partialmethod(_settings_with_inventory, path, Settings.__init__)
    )


@pytest.mark.usefixtures("approved_http_revalidation_inventory")
async def test_native_run_reuses_frozen_revalidation_and_retries_failed_generation(
    site, historical_http_case
):
    """After disabling legacy admission, the original published source, job idempotency generation.

    Online references can still be verified in the isolated database.
    """
    from test_publish import completed, queue

    c, db = site
    workspace_id, device, environment_id, resource = historical_http_case
    preview, validation = await queue(c, resource)
    receipt, _ = await completed(db, validation["id"], connected=False)
    published = await c.post(
        resource + "/publish",
        json={"revision": preview["revision"], "validationReceiptId": receipt},
    )
    assert published.status_code == 201, published.text
    selection = {
        "caseVersionIds": [published.json()["data"]["id"]],
        "environmentVersionId": environment_id,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [device["runnerId"]],
    }

    async def submit():
        response = await c.post(
            f"/api/v1/workspaces/{workspace_id}/runs",
            json=selection,
            headers={"Idempotency-Key": str(uuid4())},
        )
        assert response.status_code == 202, response.text
        run_id = response.json()["data"]["id"]
        job = await JobRow.objects.using(orm_alias(db.settings)).aget(run_id=run_id)
        return job.required_capabilities["validationJobId"]

    first = await submit()
    assert await submit() == first
    alias = orm_alias(db.settings)

    def settle_failed_revalidation():
        jobs = JobRow.objects.using(alias)
        frozen = jobs.get(business_id=validation["id"])
        replacement = jobs.get(business_id=first)
        assert replacement.snapshot_hash == frozen.snapshot_hash
        assert replacement.required_capabilities["revalidationGeneration"] == 0
        assert (
            jobs.filter(pk=replacement.pk).update(
                state="FINISHED", outcome_value="ERROR", has_outcome=True
            )
            == 1
        )

    await run_orm_transaction(alias, settle_failed_revalidation, lock_installation=True)
    next_id = await submit()
    assert next_id != first and await submit() == next_id
    next_generation = await JobRow.objects.using(alias).aget(business_id=next_id)
    assert next_generation.required_capabilities["revalidationGeneration"] == 1
    assert next_generation.required_capabilities["publishedValidationJobId"] == validation["id"]


@pytest.mark.usefixtures("approved_http_revalidation_inventory")
async def test_previously_projected_http_job_revalidates_its_immutable_bundle(
    site, historical_http_case
):
    """Reproduce a cross-version upgrade of a legacy projection receipt and an already queued test; new.

    Existing runs should share the same revalidation generated from the frozen original.
    """
    from test_lease_mysql import auth, claim_body
    from test_publish import completed, queue

    c, db = site
    ws, d, env, path = historical_http_case
    preview, validation = await queue(c, path)
    receipt, _ = await completed(db, validation["id"], connected=True)
    published_case = await c.post(
        path + "/publish", json={"revision": preview["revision"], "validationReceiptId": receipt}
    )
    assert published_case.status_code == 201, published_case.text
    selection = {
        "caseVersionIds": [published_case.json()["data"]["id"]],
        "environmentVersionId": env,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [d["runnerId"]],
    }

    async def submit():
        response = await c.post(
            f"/api/v1/workspaces/{ws}/runs",
            json=selection,
            headers={"Idempotency-Key": str(uuid4())},
        )
        assert response.status_code == 202, response.text
        return response.json()["data"]["id"]

    malformed = [await submit() for _ in range(4)]
    prior, waiting = await submit(), await submit()
    alias = orm_alias(db.settings)

    def seed_old_projection():
        original = JobRow.objects.using(alias).get(business_id=validation["id"])
        sources = CandidateSources(alias, original.created_by, ws)
        for rid in [*malformed, prior, waiting]:
            queued = JobRow.objects.using(alias).get(run_id=rid)
            assert "validationJobId" not in queued.required_capabilities
            queued.required_capabilities = {
                k: v for k, v in queued.required_capabilities.items() if k != "httpDatasets"
            }
            manifest = sources.frozen(queued.manifest_hash)
            if rid == malformed[3]:
                queued.required_capabilities = {
                    **queued.required_capabilities,
                    "httpDatasets": "1.0",
                }
            if rid not in (prior, *malformed[2:]):
                manifest.pop("compiledBundleSha256")
            if rid in malformed[2:]:
                queued.required_capabilities = {
                    **queued.required_capabilities,
                    "validationJobId": None,
                }
            if rid in (malformed[1], waiting):
                queued.required_capabilities = {
                    **queued.required_capabilities,
                    "validationJobId": original.business_id,
                }
                manifest["pendingValidationJobId"] = (
                    original.business_id if rid == waiting else str(uuid4())
                )
            queued.manifest_hash = sources.store(canonical_bytes(manifest))
            queued.save(using=alias, update_fields=["manifest_hash", "required_capabilities"])
        original.required_capabilities = {
            k: v for k, v in original.required_capabilities.items() if k != "httpDatasets"
        }
        original.save(using=alias, update_fields=["required_capabilities"])
        return (
            ValidationReceiptRow.objects.using(alias)
            .get(business_id=receipt)
            .compiled_bundle_sha256
        )

    retained = await run_orm_transaction(alias, seed_old_projection, lock_installation=True)
    later = await submit()
    body = claim_body(d)
    body["capabilities"] = {
        **body["capabilities"],
        "connectedDatasets": "2.0",
        "httpDatasets": "1.0",
    }
    response = await c.post("/api/v1/runtime/jobs/claim", headers=auth(d), json=body)
    assert response.status_code == 204, response.text
    jobs = [
        job async for job in JobRow.objects.using(alias).filter(run_id__in=[prior, waiting, later])
    ]
    assert len(jobs) == 3
    broken = [job async for job in JobRow.objects.using(alias).filter(run_id__in=malformed)]
    assert len(broken) == 4 and all(
        job.state == "FINISHED" and job.outcome == "ERROR" for job in broken
    )
    assert (
        not await AttemptRow.objects.using(alias)
        .filter(job_id__in=[job.business_id for job in broken])
        .aexists()
    )
    dependency_ids = {job.required_capabilities["validationJobId"] for job in jobs}
    assert len(dependency_ids) == 1
    replacement = await JobRow.objects.using(alias).aget(business_id=dependency_ids.pop())
    assert replacement.business_id != validation["id"]
    assert (replacement.kind, replacement.state, replacement.active_attempt_id) == (
        "VALIDATE",
        "QUEUED",
        None,
    )
    assert all(job.required_capabilities.get("httpDatasets") == "1.0" for job in jobs)
    assert replacement.required_capabilities["httpDatasets"] == "1.0"
    assert replacement.required_capabilities["publishedValidationJobId"] == validation["id"]
    assert (
        await ValidationReceiptRow.objects.using(alias).aget(business_id=receipt)
    ).compiled_bundle_sha256 == retained


@pytest.mark.parametrize("ready", [False, True], ids=["pending", "ready"])
async def test_historical_scheduler_redirect_keeps_only_its_original_lineage(
    site, historical_http_case, dataset_deployment, monkeypatch, ready, tmp_path
):
    """Use the old-generation scheduler's real redirect write and a revoked publisher.

    Only the validation derived from the original manifest can resume execution, and other same-source validations
    cannot borrow it.
    """
    from test_http_datasets import REF
    from test_lease_mysql import auth, claim_body
    from test_publish import completed, queue
    from srv.resources.datasets.services import connected_datasets as connected
    from srv.execution.services import runs

    c, db = site
    ws, d, env, path = historical_http_case
    editor = await new_member(c, ws, "old-publisher@example.com", "ADMIN")
    deployment = dataset_deployment[REF]
    dataset_deployment[REF] = deployment.model_copy(
        update={"user_ids": [*deployment.user_ids, editor]}
    )

    async def claim(live=False):
        body = claim_body(d)
        body["capabilities"] = {
            **body["capabilities"],
            "connectedDatasets": "2.0",
            **({"httpDatasets": "1.0"} if live else {}),
        }
        return await c.post("/api/v1/runtime/jobs/claim", headers=auth(d), json=body)

    async def submit(original):
        response = await c.post(
            f"/api/v1/workspaces/{ws}/runs",
            headers={"Idempotency-Key": str(uuid4())},
            json={
                "draftValidationJobId": original,
                "environmentVersionId": env,
                "roleKeys": ["reader"],
                "browsers": ["chromium"],
                "runtimeIds": [d["runnerId"]],
            },
        )
        assert response.status_code == 202, response.text
        return response.json()["data"]["id"]

    with monkeypatch.context() as old:
        # Here replay the static capability input from 15cb5cc; the normal scheduler still builds revalidation
        # itself, chooses the idempotency key, rewrites dependencies, and retains the original manifest.
        old.setattr(connected, "http_capabilities", lambda _: {})
        old.setattr(runs, "http_capabilities", lambda _: {})
        async with client(c, "old-publisher@example.com") as publisher:
            preview, validation = await queue(publisher, path)
            original = validation["id"]
            receipt_id, _ = await completed(db, original, connected=False)
            published = await publisher.post(
                path + "/publish",
                json={"revision": preview["revision"], "validationReceiptId": receipt_id},
            )
            assert published.status_code == 201, published.text
        assert (await c.delete(f"/api/v1/workspaces/{ws}/members/{editor}")).status_code == 200
        good, wrong = await submit(original), await submit(original)
        assert (await claim()).status_code == 204
        alias = orm_alias(db.settings)

        def seed_redirected_validation():
            jobs = JobRow.objects.using(alias)
            candidates = list(jobs.filter(run_id__in=[good, wrong]))
            assert len(candidates) == 2
            redirected = candidates[0].required_capabilities["validationJobId"]
            assert redirected != original
            replacement = jobs.get(business_id=redirected)
            sources = CandidateSources(alias, replacement.created_by, ws)
            for job in candidates:
                case = CaseExecutionRow.objects.using(alias).get(business_id=job.case_execution_id)
                assert case.provenance["validationJobId"] == original
                assert sources.frozen(job.manifest_hash)["pendingValidationJobId"] == original
                assert job.required_capabilities["validationJobId"] == redirected
            assert replacement.required_capabilities["publishedValidationJobId"] == original
            subject = jobs.get(business_id=original)
            source = sources.frozen(subject.snapshot_hash)
            receipt = ValidationReceiptRow.objects.using(alias).get(business_id=receipt_id)
            bundle = sources.frozen(receipt.compiled_bundle_sha256)
            sibling, _ = revalidate_bundle(
                sources,
                RevalidationRequest(
                    database=db,
                    initiator=replacement.initiator_user_id,
                    token_id=None,
                    plan_id=None,
                    after_commit=lambda _: None,
                ),
                ValidatedBundle(replacement, source, bundle, receipt),
            )
            assert sibling.validation_key != replacement.validation_key
            sibling.required_capabilities = {
                **sibling.required_capabilities,
                "publishedValidationJobId": original,
                "revalidationGroup": replacement.required_capabilities["revalidationGroup"],
            }
            sibling.save(using=alias, update_fields=["required_capabilities"])
            rejected = next(job for job in candidates if job.run_id == wrong)
            rejected.required_capabilities = {
                **rejected.required_capabilities,
                "validationJobId": sibling.business_id,
            }
            rejected.save(using=alias, update_fields=["required_capabilities"])
            return redirected, sibling.business_id, rejected.business_id

        redirected, sibling_id, bad_id = await run_orm_transaction(
            alias, seed_redirected_validation, lock_installation=True
        )
        if ready:
            good_receipt, _ = await completed(db, redirected, connected=True)
            wrong_receipt, _ = await completed(db, sibling_id, connected=True)
            alias = orm_alias(db.settings)

            def finish_old_redirects():
                for identity in (redirected, sibling_id):
                    finished = JobRow.objects.using(alias).get(business_id=identity)
                    actual = AttemptRow.objects.using(alias).get(
                        business_id=finished.active_attempt_id
                    )
                    assert (actual.phase, actual.outcome) == ("FINISHED", "PASSED")
                    JobRow.objects.using(alias).filter(pk=finished.pk).update(
                        outcome_value="PASSED", has_outcome=True
                    )
                receipts = ValidationReceiptRow.objects.using(alias)
                alternate = receipts.get(business_id=wrong_receipt)
                sources = CandidateSources(alias, alternate.created_by, ws)
                descriptor = sources.frozen(alternate.compiled_bundle_sha256)
                entry = next(file for file in descriptor["files"] if file["path"] == "entry.ts")
                alternate_body = b"// independent synthetic compiler build\nexport {};\n"
                entry.update(sha256=sources.store(alternate_body), sizeBytes=len(alternate_body))
                wrong_digest = sources.store(canonical_bytes(descriptor))
                receipts.filter(pk=alternate.pk).update(compiled_bundle_sha256=wrong_digest)
                good_digest = receipts.get(business_id=good_receipt).compiled_bundle_sha256
                assert wrong_digest != good_digest
                CapacityPoolRow.objects.using(alias).create(
                    key="00/global/browser", limit=4, used=4
                )
                return wrong_digest, good_digest

            wrong_digest, good_digest = await run_orm_transaction(
                alias, finish_old_redirects, lock_installation=True
            )
            # The old claimer has written the final bundle, and the full browser pool in the database then rejects
            # dispatch, so the two TESTs without an explicit dependency remain queued.
            assert (await claim()).status_code == 204
            alias = orm_alias(db.settings)

            def verify_old_redirects():
                for run_id, expected_digest in ((good, good_digest), (wrong, wrong_digest)):
                    queued = JobRow.objects.using(alias).get(run_id=run_id)
                    assert (queued.state, queued.wait_reason) == ("QUEUED", "CAPACITY")
                    assert "validationJobId" not in queued.required_capabilities
                    manifest = CandidateSources(alias, queued.created_by, ws).frozen(
                        queued.manifest_hash
                    )
                    assert "pendingValidationJobId" not in manifest
                    assert manifest["compiledBundleSha256"] == expected_digest
                    case = CaseExecutionRow.objects.using(alias).get(
                        business_id=queued.case_execution_id
                    )
                    assert case.provenance["validationJobId"] == original
                assert (
                    CapacityPoolRow.objects.using(alias)
                    .filter(key="00/global/browser")
                    .update(used=0)
                    == 1
                )

            await run_orm_transaction(alias, verify_old_redirects, lock_installation=True)

    assert (await claim()).status_code == 204
    jobs = JobRow.objects.using(alias)
    good_job = await jobs.aget(run_id=good)
    rejected = await jobs.aget(business_id=bad_id)
    assert (good_job.state, good_job.required_capabilities.get("httpDatasets")) == ("QUEUED", "1.0")
    assert good_job.required_capabilities["validationJobId"] == (original if ready else redirected)
    assert (rejected.state, rejected.outcome) == ("FINISHED", "ERROR")
    assert not await AttemptRow.objects.using(alias).filter(job_id=bad_id).aexists()
    expected_test = good_job.business_id
    if ready:
        assert (await claim(live=True)).status_code == 204
        queued = await jobs.aget(business_id=expected_test)
        replacement_id = queued.required_capabilities["validationJobId"]
        fresh = await jobs.aget(business_id=replacement_id)
        assert fresh.required_capabilities["httpDatasets"] == "1.0"
        assert fresh.required_capabilities["publishedValidationJobId"] == original
        assert replacement_id not in (original, redirected, sibling_id)
    else:
        from test_runs_mysql import historical_compiler_settings
        from srv.execution.services.server_compilation import _claim

        replacement_id = redirected
        static_worker = historical_compiler_settings(tmp_path, connected=True)
        assert await _claim(db, static_worker) is None
        waiting = await jobs.aget(business_id=redirected)
        assert waiting.required_capabilities["httpDatasets"] == "1.0"
        assert (waiting.state, waiting.server_compilation_id) == ("QUEUED", None)
    await completed(db, replacement_id, connected=True)
    result = await claim(live=True)
    assert result.status_code == 200, result.text
    assert (result.json()["data"]["jobId"], result.json()["data"]["jobKind"]) == (
        expected_test,
        "TEST",
    )


def test_lifecycle_dependencies_and_protected_occurrences_share_compiler_paths():
    """Verify assets referenced by prepare and cleanup branches are included in frozen dependencies.

    Protected events accept only compiler-generated occurrence positions while rejecting forged paths.
    """
    from srv.resources.datasets.services.connected_datasets import protected_occurrences
    from srv.resources.services.resource import asset_references

    case = {
        "versionId": "case",
        "kind": "CASE",
        "document": {
            "steps": [{"action": "goto"}],
            "lifecycle": {
                "prepare": [{"action": "callFlow", "versionId": "setup_flow"}],
                "cleanup": [
                    {
                        "on": "FAILURE",
                        "steps": [
                            {
                                "action": "goto",
                                "afterAssertions": [
                                    {"type": "template", "severity": "BLOCK", "versionId": "check"}
                                ],
                            }
                        ],
                    }
                ],
            },
        },
    }
    source = {
        "assets": [
            case,
            {
                "versionId": "setup_flow",
                "kind": "FLOW",
                "document": {"steps": [{"action": "goto"}]},
            },
            {
                "versionId": "check",
                "kind": "ASSERTION_TEMPLATE",
                "document": {"assertions": [{"type": "url", "severity": "BLOCK", "expected": "/"}]},
            },
        ]
    }

    def wire(path):
        return "v_" + sha256(("/assets/0/document/" + path).encode()).hexdigest()

    assert asset_references(case) == [("check", "ASSERTION"), ("setup_flow", "FLOW")]
    steps, assertions = protected_occurrences(source, "case", {})
    cleanup = "lifecycle/cleanup/0/steps/0"
    assert set(steps) == {
        wire("steps/0"),
        wire("lifecycle/prepare/0"),
        wire("lifecycle/prepare/0/flow/0"),
        wire(cleanup),
    }
    assert assertions == {
        (wire(cleanup), wire(cleanup + "/afterAssertions/0/template/0")): ("CASE", "BLOCK")
    }
