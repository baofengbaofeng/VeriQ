import asyncio
import pytest
from hashlib import sha256
from test_auth import setup, login
from test_workspace import workspace
from test_lease_mysql import queued_browser_jobs, device, claim_body, auth
from srv.reports.services.artifact import S3ArtifactStore
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.models import AttemptUploadRow


@pytest.mark.parametrize("site", ["S3"], indirect=True)
async def test_revocation_during_real_s3_staging_never_commits_upload(site, monkeypatch):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    await queued_browser_jobs(c, db, ws, 1)
    credential = await device(c, ws)
    claim = (
        await c.post(
            "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
        )
    ).json()["data"]
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    endpoint = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    assert (
        await c.post(endpoint + "/activate", json=proof, headers=auth(credential))
    ).status_code == 200
    data = b"actual staged restricted bytes"
    created = await c.post(
        endpoint + "/artifact-uploads",
        json={
            **proof,
            "kind": "TRACE",
            "filename": "trace.zip",
            "contentType": "application/zip",
            "sha256": sha256(data).hexdigest(),
            "sizeBytes": len(data),
            "sensitivity": "REDACTED",
        },
        headers=auth(credential),
    )
    assert created.status_code == 201
    upload = created.json()["data"]
    staged, release = asyncio.Event(), asyncio.Event()
    original = S3ArtifactStore.put

    async def paused(self, *args):
        await original(self, *args)
        staged.set()
        await release.wait()

    monkeypatch.setattr(S3ArtifactStore, "put", paused)
    pending = asyncio.create_task(
        c.put(
            upload["uploadUrl"] + "?offset=0",
            content=data,
            headers={
                **auth(credential),
                "Content-Type": "application/octet-stream",
                "X-VeriQ-Lease-Token": claim["leaseToken"],
                "X-VeriQ-Fencing-Token": str(claim["fencingToken"]),
            },
        )
    )
    try:
        await asyncio.wait_for(staged.wait(), 10)
        # The file write has completed while commit still waits for the barrier; revoking the device succeeds
        # now, showing the installation lock was released, and the upload request is rejected after the barrier
        # opens.
        revoked = await asyncio.wait_for(
            c.post(f"/api/v1/workspaces/{ws}/runtimes/{credential['runnerId']}/revoke", json={}), 5
        )
        assert revoked.status_code == 200
    finally:
        release.set()
    result = await pending
    assert result.status_code in {401, 403}
    alias = orm_alias(db.settings)
    row = await run_orm_transaction(
        alias,
        lambda: AttemptUploadRow.objects.using(alias).get(
            workspace_id=ws, business_id=upload["artifactId"]
        ),
    )
    assert not row.complete
