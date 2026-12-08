"""Verify the production entry points for evidence publication, retirement, credential masking, and retry summaries.

Reproducing races and recovery boundaries among these paths.
"""

import asyncio
import json
from base64 import b64encode
from datetime import timedelta
from hashlib import sha256
from urllib.parse import quote
from uuid import uuid4
import httpx
import pytest
from employee_fixture import login, setup, workspace
from execution_fixture import device
from test_lease_mysql import auth, claim_body, queued_browser_jobs
from test_completion_mysql import upload
from test_stream import event
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.credentials.models import CredentialVersionRow
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
from srv.reports.models import ArtifactPublicationRow, ArtifactRow, AttemptUploadRow
from srv.reports.services.artifact import FileArtifactStore, S3ArtifactStore, key


async def active(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    jobs = await queued_browser_jobs(c, db, ws, 1)
    credential = await device(c, ws)
    claim = (
        await c.post(
            "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
        )
    ).json()["data"]
    endpoint = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    assert (
        await c.post(endpoint + "/activate", json=proof, headers=auth(credential))
    ).status_code == 200
    return c, db, ws, jobs[0], credential, claim, endpoint, proof


async def maintenance(c, ws):
    account = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Review retirement"}
        )
    ).json()["data"]
    token = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
            json={"purpose": "MAINTENANCE", "operations": ["artifacts/expire"]},
        )
    ).json()["data"]["token"]

    async def expire():
        response = await c.post(
            "/internal/v1/maintenance/artifacts/expire",
            json={"workspaceId": ws, "limit": 100},
            headers={"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
        )
        assert response.status_code == 200, response.text

    return expire


async def test_online_run_evidence_filters_retained_upload_kinds(site):
    c, db, ws, job_id, credential, claim, _, _ = await active(site)
    await upload(c, credential, claim, b"test log line", "test.log", "LOG")
    await upload(c, credential, claim, b"<p>Test</p>", "test.html", "HTML")
    job = await JobRow.objects.using(orm_alias(db.settings)).aget(business_id=job_id)
    path = f"/api/v1/workspaces/{ws}/runs/{job.run_id}/report/artifacts"
    result = await c.get(
        path,
        params={
            "caseExecutionId": job.case_execution_id,
            "states": "AVAILABLE,EXPIRED",
            "kinds": "LOG,TRACE",
            "size": 1,
        },
    )
    assert result.status_code == 200, result.text
    data = result.json()["data"]
    assert data["total"] == 1
    assert [(item["kind"], item["state"]) for item in data["items"]] == [("LOG", "AVAILABLE")]


@pytest.mark.parametrize("site", ["FILE", "S3"], indirect=True)
async def test_r1_source_promotion_before_raw_publication_cannot_leave_late_bytes(
    site, monkeypatch
):
    c, db, ws, _, credential, claim, endpoint, proof = await active(site)
    raw = b"synthetic protected bytes shared with immutable source"
    digest = sha256(raw).hexdigest()
    response = await c.post(
        endpoint + "/artifact-uploads",
        json={
            **proof,
            "kind": "LOG",
            "filename": "raw.log",
            "contentType": "text/plain",
            "sha256": digest,
            "sizeBytes": len(raw),
            "sensitivity": "REDACTED",
        },
        headers=auth(credential),
    )
    assert response.status_code == 201
    created = response.json()["data"]
    entered, resume = asyncio.Event(), asyncio.Event()
    original = FileArtifactStore.put
    physical = []
    original_s3 = S3ArtifactStore.put

    async def before_publish(store, workspace_id, sha, content, incarnation=None):
        physical.append((store, workspace_id, sha, incarnation))
        entered.set()
        await resume.wait()
        return await (original if isinstance(store, FileArtifactStore) else original_s3)(
            store, workspace_id, sha, content, incarnation
        )

    monkeypatch.setattr(FileArtifactStore, "put", before_publish)
    monkeypatch.setattr(S3ArtifactStore, "put", before_publish)
    pending = asyncio.create_task(
        c.put(
            created["uploadUrl"] + "?offset=0",
            content=raw,
            headers={
                **auth(credential),
                "Content-Type": "application/octet-stream",
                "X-VeriQ-Lease-Token": claim["leaseToken"],
                "X-VeriQ-Fencing-Token": str(claim["fencingToken"]),
            },
        )
    )
    expire = await maintenance(c, ws)
    try:
        await asyncio.wait_for(entered.wait(), 10)
        await upload(c, credential, claim, raw, "source.ts", "SOURCE")
        await expire()
        resume.set()
        result = await asyncio.wait_for(pending, 10)
        assert result.status_code == 409
        await expire()
        store, workspace_id, sha, incarnation = physical[0]
        if isinstance(store, FileArtifactStore):
            assert store._path(workspace_id, sha, incarnation).read_bytes() == b""
        else:
            retired = await asyncio.to_thread(
                store.client.get_object,
                Bucket=store.bucket,
                Key=key(workspace_id, sha, incarnation),
            )
            assert retired["Body"].read() == b""
            retired["Body"].close()
        with pytest.raises(ValueError):
            await store.read(workspace_id, sha, len(raw), incarnation)
        alias = orm_alias(db.settings)

        def end_attempt():
            assert read_native_artifact(alias, ws, digest).content == raw
            AttemptRow.objects.using(alias).filter(
                workspace_id=ws, business_id=claim["attemptId"]
            ).update(
                phase="FINISHED",
                outcome_value="ERROR",
                has_outcome=True,
                finished_at_value=now() - timedelta(days=40),
                has_finished_at=True,
            )

        await run_orm_transaction(alias, end_attempt, lock_installation=True)
        await expire()

        def assert_source_survives():
            upload = AttemptUploadRow.objects.using(alias).get(
                workspace_id=ws, business_id=created["artifactId"]
            )
            assert upload.has_expired_at
            assert read_native_artifact(alias, ws, digest).content == raw

        await run_orm_transaction(alias, assert_source_survives)
    finally:
        resume.set()
        await pending


@pytest.mark.parametrize("encoding", ["exact", "url", "base64"])
async def test_r2_revoked_pinned_keys_are_withheld_in_history_and_sse_without_protocol_loss(
    site, encoding
):
    c, db, ws, job_id, credential, claim, endpoint, proof = await active(site)
    secret = "synthetic/key credential!"
    forms = [secret, quote(secret, safe=""), b64encode(secret.encode()).decode()]
    pin = (
        await c.post(
            f"/api/v1/workspaces/{ws}/credentials",
            json={
                "secretRef": "review",
                "value": {"token": secret, "protocolCoincidence": "sequence"},
                "allowedIdentityIds": ["reader"],
            },
        )
    ).json()["data"]["versionId"]
    alias = orm_alias(db.settings)

    def pin_revoked_version():
        digest = store_native_artifact(
            alias,
            ws,
            canonical_bytes({"secretVersions": [{"secretRef": "review", "versionId": pin}]}),
            "SYSTEM:TEST",
        )
        AttemptRow.objects.using(alias).filter(
            workspace_id=ws, business_id=claim["attemptId"]
        ).update(snapshot_hash=digest)
        CredentialVersionRow.objects.using(alias).filter(workspace_id=ws, business_id=pin).update(
            revoked=True
        )
        return JobRow.objects.using(alias).get(workspace_id=ws, business_id=job_id).run_id

    run_id = await run_orm_transaction(alias, pin_revoked_version, lock_installation=True)
    actual = {
        forms[["exact", "url", "base64"].index(encoding)]: "record",
        "[REDACTED]": "do not merge",
    }
    document = {
        "schemaVersion": "1.0",
        "attemptId": claim["attemptId"],
        "sequence": 1,
        "timestamp": "2026-11-11T12:00:00Z",
        "type": "ASSERTION_RESULT",
        "stepId": "step",
        "assertionId": "assertion",
        "payload": {
            "expectedSource": "REQ-review",
            "status": "PASSED",
            "severity": "BLOCK",
            "durationMs": 1,
            "expected": {"safe": "expected"},
            "actual": {"present": True, "value": actual},
        },
    }
    posted = await c.post(
        endpoint + "/events", json={**proof, "events": [document]}, headers=auth(credential)
    )
    assert posted.status_code == 200, posted.text

    def check(projected):
        text = json.dumps(projected)
        assert all(form not in text for form in forms)
        assert projected["sequence"] == 1 and projected["type"] == "ASSERTION_RESULT"
        assert projected["valuesAvailable"] is True
        assert projected["payload"]["actual"] == {"present": True, "value": "[REDACTED]"}
        assert projected["payload"]["expected"] == {"safe": "expected"}

    history = await c.get(f"/api/v1/workspaces/{ws}/attempts/{claim['attemptId']}/history")
    assert history.status_code == 200
    check(history.json()["data"]["items"][0])
    async with httpx.AsyncClient(
        base_url=str(c.base_url), cookies=c.cookies, headers=c.headers, timeout=10
    ) as raw:
        async with raw.stream(
            "POST", f"/api/v1/workspaces/{ws}/runs/{run_id}/events/stream", json={}
        ) as response:
            assert response.status_code == 200
            check((await event(response.aiter_lines()))["data"]["events"][0])


async def test_r4_first_pass_uses_attempt_number_not_uuid_order(site):
    c, db, ws, job_id, _, claim, _, _ = await active(site)
    alias = orm_alias(db.settings)

    def seed_retry_order():
        attempts = AttemptRow.objects.using(alias).filter(workspace_id=ws)
        first = attempts.get(business_id=claim["attemptId"])
        first.phase = "FINISHED"
        first.outcome_value = "FAILED"
        first.has_outcome = True
        first.finished_at_value = now()
        first.has_finished_at = True
        first.save(
            using=alias,
            update_fields=[
                "phase",
                "outcome_value",
                "has_outcome",
                "finished_at_value",
                "has_finished_at",
            ],
        )
        values = {
            field.attname: getattr(first, field.attname)
            for field in AttemptRow._meta.concrete_fields
            if not field.primary_key
        }
        second = "00000000-0000-4000-8000-000000000001"
        assert second < first.business_id
        values.update(business_id=second, attempt_no=2, outcome_value="PASSED")
        attempts.create(**values)
        jobs = JobRow.objects.using(alias).filter(workspace_id=ws, business_id=job_id)
        job = jobs.get()
        summary = {"state": "FINISHED", "outcome_value": "UNSTABLE", "has_outcome": True}
        jobs.update(**summary)
        CaseExecutionRow.objects.using(alias).filter(
            workspace_id=ws, business_id=job.case_execution_id
        ).update(**summary)
        RunRow.objects.using(alias).filter(workspace_id=ws, business_id=job.run_id).update(
            **summary
        )
        return job.run_id

    run_id = await run_orm_transaction(alias, seed_retry_order, lock_installation=True)
    response = await c.get(f"/api/v1/workspaces/{ws}/runs/{run_id}/report")
    assert response.status_code == 200, response.text
    report = response.json()["data"]
    assert report["statistics"]["firstPassCount"] == 0
    assert report["statistics"]["retryPassCount"] == 1
    assert report["run"]["outcome"] == report["cases"][0]["outcome"] == "UNSTABLE"
    assert [a["attemptNo"] for a in report["cases"][0]["attempts"]] == [1, 2]
    diagnostic = f"/api/v1/workspaces/{ws}/runs/{run_id}/diagnostics"
    failures = await c.get(diagnostic, params={"kind": "FAILURE", "q": "fail", "size": 1})
    assert failures.status_code == 200, failures.text
    assert failures.json()["data"]["items"] == [
        {"kind": "FAILURE", "code": "FAILED", "occurrences": 1}
    ]
    cases = await c.get(diagnostic, params={"kind": "RETRY_RECOVERY"})
    assert cases.status_code == 200, cases.text
    assert cases.json()["data"]["items"] == [
        {
            "kind": "RETRY_RECOVERY",
            "caseExecutionId": report["cases"][0]["id"],
            "firstOutcome": "FAILED",
            "attemptCount": 2,
        }
    ]
    failure, recovery = failures.json()["data"]["items"][0], cases.json()["data"]["items"][0]
    for params, items, total in (
        ({"size": 2}, [failure, recovery], 2),
        ({"size": 1}, [failure], 2),
        ({"size": 1, "page": 2}, [recovery], 2),
        ({"size": 1, "page": 3}, [], 2),
        ({"size": 2, "q": "fAiL"}, [failure], 1),
        ({"size": 2, "q": recovery["caseExecutionId"]}, [recovery], 1),
        ({"size": 2, "q": "does-not-match"}, [], 0),
    ):
        combined = await c.get(diagnostic, params={"kind": "ALL", **params})
        assert combined.status_code == 200, combined.text
        assert combined.json()["data"] == {
            "items": items,
            "page": params.get("page", 1),
            "size": params["size"],
            "total": total,
            "totalPages": (total + params["size"] - 1) // params["size"],
        }
    distant = await c.get(diagnostic, params={"kind": "RETRY_RECOVERY", "page": 2, "size": 1})
    assert distant.json()["data"] == {
        "items": [],
        "page": 2,
        "size": 1,
        "total": 1,
        "totalPages": 1,
    }
    assert (await c.get(diagnostic, params={"kind": "UNKNOWN"})).status_code == 400
    other_workspace = await workspace(c, "other")
    foreign = diagnostic.replace(ws, other_workspace)
    assert (await c.get(foreign, params={"kind": "ALL"})).status_code == 404
    case_url = diagnostic.removesuffix("/diagnostics") + "/report/cases"
    matches = await c.get(case_url, params={"failureCode": "FAILED", "size": 1})
    assert matches.status_code == 200, matches.text
    filtered = matches.json()["data"]
    assert filtered["total"] == 1
    assert [case["id"] for case in filtered["items"]] == [recovery["caseExecutionId"]]
    assert [attempt["id"] for attempt in filtered["items"][0]["attempts"]] == [claim["attemptId"]]
    filters = {
        "includeDiagnostics": "true",
        "diagnosticKinds": "FAILURE,RETRY_RECOVERY",
        "failureCodes": "ERROR,FAILED",
    }
    unified = await c.get(case_url, params={**filters, "status": "UNSTABLE", "size": 1})
    assert unified.status_code == 200, unified.text
    assert unified.json()["data"]["items"] == [
        {**report["cases"][0], "diagnostics": {"failureCodes": ["FAILED"], "retryRecovered": True}}
    ]
    for extra in ({"failureCodes": "ERROR"}, {"status": "PASSED"}, {"page": 2}):
        excluded = await c.get(case_url, params={**filters, **extra})
        assert excluded.status_code == 200 and excluded.json()["data"]["items"] == []
    for extra in (
        {"failureCodes": "FAILED,"},
        {"diagnosticKinds": "UNKNOWN"},
        {"failureCode": "FAILED"},
        {"includeDiagnostics": "invalid"},
    ):
        assert (await c.get(case_url, params={**filters, **extra})).status_code == 400
    assert (await c.get(case_url.replace(ws, other_workspace), params=filters)).status_code == 404
    missing = await c.get(case_url, params={"failureCode": "ERROR"})
    assert missing.status_code == 200 and missing.json()["data"]["total"] == 0
    recovered = await c.get(case_url, params={"caseExecutionId": recovery["caseExecutionId"]})
    assert recovered.status_code == 200
    assert recovered.json()["data"]["items"] == report["cases"]
    selected = await c.get(case_url, params={"status": "UNSTABLE", "size": 1})
    assert selected.status_code == 200
    assert selected.json()["data"]["items"] == report["cases"]
    finished = await c.get(case_url, params={"status": "FINISHED"})
    assert finished.status_code == 200 and finished.json()["data"]["total"] == 0
    assert (await c.get(case_url, params={"status": "invalid"})).status_code == 400
    unstable = await c.get(case_url, params={"status": "UNSTABLE", "size": 1})
    assert unstable.status_code == 200
    assert unstable.json()["data"]["items"] == report["cases"]
    finished = await c.get(case_url, params={"status": "FINISHED"})
    assert finished.status_code == 200 and finished.json()["data"]["total"] == 0
    assert (await c.get(case_url, params={"status": "invalid"})).status_code == 400
    assert (await c.get(case_url, params={"failureCode": "invalid"})).status_code == 400
    assert (await c.get(case_url, params={"caseExecutionId": "invalid"})).status_code == 400
    assert (
        await c.get(case_url.replace(ws, other_workspace), params={"failureCode": "FAILED"})
    ).status_code == 404

    await run_orm_transaction(
        alias,
        lambda: (
            AttemptRow.objects.using(alias)
            .filter(business_id=claim["attemptId"])
            .update(facts={"metadataExpiredAt": "2026-11-11T00:00:00Z"})
        ),
        lock_installation=True,
    )
    assert (await c.get(diagnostic)).status_code == 410
    assert (await c.get(diagnostic, params={"kind": "ALL", "page": 15})).status_code == 410
    assert (await c.get(case_url, params={"failureCode": "FAILED"})).status_code == 410
    assert (await c.get(case_url, params=filters)).status_code == 410


@pytest.mark.parametrize("site", ["FILE", "S3"], indirect=True)
@pytest.mark.parametrize("published", [False, True])
async def test_r1_persisted_interrupted_publication_recovers_without_request_cleanup(
    site, monkeypatch, published
):
    c, db, ws, _, credential, claim, endpoint, proof = await active(site)
    raw = b"synthetic crash-recovery private bytes"
    digest = sha256(raw).hexdigest()
    created = (
        await c.post(
            endpoint + "/artifact-uploads",
            json={
                **proof,
                "kind": "LOG",
                "filename": "interrupted.log",
                "contentType": "text/plain",
                "sha256": digest,
                "sizeBytes": len(raw),
                "sensitivity": "REDACTED",
            },
            headers=auth(credential),
        )
    ).json()["data"]
    methods = {FileArtifactStore: FileArtifactStore.put, S3ArtifactStore: S3ArtifactStore.put}
    observed = []

    async def interrupted(store, workspace_id, sha, content, incarnation=None):
        observed.append((store, incarnation))
        if published:
            await methods[type(store)](store, workspace_id, sha, content, incarnation)
        raise OSError("synthetic interrupted storage operation")

    for cls in methods:
        monkeypatch.setattr(cls, "put", interrupted)
    result = await c.put(
        created["uploadUrl"] + "?offset=0",
        content=raw,
        headers={
            **auth(credential),
            "Content-Type": "application/octet-stream",
            "X-VeriQ-Lease-Token": claim["leaseToken"],
            "X-VeriQ-Fencing-Token": str(claim["fencingToken"]),
        },
    )
    assert result.status_code == 500
    store, incarnation = observed[0]
    alias = orm_alias(db.settings)
    publications = ArtifactPublicationRow.objects.using(alias).filter(
        workspace_id=ws, business_id=incarnation
    )

    def expire_lease():
        assert publications.get().state == "PENDING"
        # First let the lease expire in the database, then retire the publication with the maintenance task,
        # and finally replay only the create write and verify the empty-content barrier for both storage backends.
        AttemptRow.objects.using(alias).filter(
            workspace_id=ws, business_id=claim["attemptId"]
        ).update(lease_expires_at=now() - timedelta(seconds=1))

    await run_orm_transaction(alias, expire_lease, lock_installation=True)
    expire = await maintenance(c, ws)
    await expire()

    def assert_retired():
        assert publications.get().state == "RETIRED"
        assert ArtifactRow.objects.using(alias).get(workspace_id=ws, sha256=digest).has_expired_at
        upload = AttemptUploadRow.objects.using(alias).get(
            workspace_id=ws, business_id=created["artifactId"]
        )
        assert not upload.complete

    await run_orm_transaction(alias, assert_retired)
    with pytest.raises(ValueError):
        await methods[type(store)](store, ws, digest, raw, incarnation)
    await expire()
    if isinstance(store, FileArtifactStore):
        assert store._path(ws, digest, incarnation).read_bytes() == b""
    else:
        retired = await asyncio.to_thread(
            store.client.get_object, Bucket=store.bucket, Key=key(ws, digest, incarnation)
        )
        assert retired["Body"].read() == b""
        retired["Body"].close()


async def test_r1_empty_evidence_cannot_read_through_a_retired_publication(site):
    c, db, ws, _, credential, claim, _, _ = await active(site)
    digest = await upload(c, credential, claim, b"", "empty.bin", "DOWNLOAD")
    alias = orm_alias(db.settings)

    def retire_publication():
        artifact = ArtifactRow.objects.using(alias).get(workspace_id=ws, sha256=digest)
        assert artifact.has_storage_incarnation
        ArtifactPublicationRow.objects.using(alias).filter(
            workspace_id=ws, business_id=artifact.storage_incarnation
        ).update(state="RETIRED")
        return (
            AttemptUploadRow.objects.using(alias)
            .get(workspace_id=ws, attempt_id=claim["attemptId"], sha256=digest)
            .business_id
        )

    upload_id = await run_orm_transaction(alias, retire_publication, lock_installation=True)
    path = f"/api/v1/workspaces/{ws}/attempts/{claim['attemptId']}/artifacts/{upload_id}"
    assert (await c.get(path)).status_code == 410
