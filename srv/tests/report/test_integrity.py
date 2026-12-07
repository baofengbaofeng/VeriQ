from datetime import timedelta
from uuid import uuid4

from test_auth import setup, login
from test_workspace import workspace
from test_lease_mysql import queued_browser_jobs
from srv.core.clock import now
from srv.execution.models import AttemptRow, JobRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.models import ArtifactRow, AttemptUploadRow
from srv.workspaces.models import MemberRow
import pytest


@pytest.mark.parametrize("legacy_inline", [False, True])
@pytest.mark.parametrize("outcome, days", [("PASSED", 14), ("INCOMPLETE", 30)])
async def test_raw_trace_claimed_redacted_requires_current_environment_permission(
    site, legacy_inline, outcome, days
):
    from test_lease_mysql import device, auth, claim_body
    from test_completion_mysql import upload

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    await queued_browser_jobs(c, db, ws, 1)
    credential = await device(c, ws)
    response = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
    )
    assert response.status_code == 200, response.text
    claim = response.json()["data"]
    proof = {key: claim[key] for key in ["leaseToken", "fencingToken"]}
    assert (
        await c.post(
            f"/api/v1/runtime/attempts/{claim['attemptId']}/activate",
            json=proof,
            headers=auth(credential),
        )
    ).status_code == 200
    alias = orm_alias(db.settings)
    attempts = AttemptRow.objects.using(alias).filter(
        workspace_id=ws, business_id=claim["attemptId"]
    )

    def activated_run():
        activated = attempts.get()
        assert activated.execution_provenance is not None
        assert activated.execution_provenance["trustStatus"] == "USER_REGISTERED"
        return JobRow.objects.using(alias).get(workspace_id=ws, business_id=activated.job_id).run_id

    run_id = await run_orm_transaction(alias, activated_run)
    legacy = await c.get(
        f"/api/v1/workspaces/{ws}/runs/{run_id}/attempts/{claim['attemptId']}/display"
    )
    assert legacy.status_code == 200 and legacy.json()["data"]["metadataStatus"] == "ABSENT"
    raw = b"protocol-fixture-not-a-real-trace: synthetic-private-credential"
    digest = await upload(c, credential, claim, raw, "trace.zip", "TRACE")
    shared = b"shared-source-and-evidence-protocol-fixture"
    await upload(c, credential, claim, shared, "shared.log", "LOG")
    await upload(c, credential, claim, shared, "source.ts", "SOURCE")
    upload_id = await run_orm_transaction(
        alias,
        lambda: (
            AttemptUploadRow.objects.using(alias)
            .get(workspace_id=ws, attempt_id=claim["attemptId"], sha256=digest)
            .business_id
        ),
    )
    path = f"/api/v1/workspaces/{ws}/attempts/{claim['attemptId']}/artifacts/{upload_id}"
    owner = await c.get(path)
    assert owner.status_code == 200, owner.text
    assert owner.content == raw
    assert owner.headers["x-content-type-options"] == "nosniff"
    assert "attachment" in owner.headers["content-disposition"]
    actor = (await c.get("/api/v1/account")).json()["data"]["id"]
    member = MemberRow.objects.using(alias).filter(workspace_id=ws, user_id=actor)
    await run_orm_transaction(alias, lambda: member.update(role="EXECUTOR"), lock_installation=True)
    assert (await c.get(path)).status_code == 403

    # The retention case expires an artifact actually uploaded earlier, verifying that after the download
    # entry point fails, the original attempt's outcome and evidence state remain readable.
    def prepare_retention_fixture():
        member.update(role="OWNER", status="ACTIVE")
        attempts.update(
            phase="FINISHED",
            outcome_value=outcome,
            has_outcome=True,
            created_at=now() - timedelta(days=40),
            facts={"business": "PASSED", "cleanup": "NOT_REQUIRED", "evidence": "INCOMPLETE"},
        )
        if legacy_inline:
            ArtifactRow.objects.using(alias).filter(workspace_id=ws, sha256=digest).update(
                content=raw, has_content=True, storage_backend="INLINE"
            )

    await run_orm_transaction(alias, prepare_retention_fixture, lock_installation=True)
    account = (
        await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Retention"})
    ).json()["data"]
    issued = await c.post(
        f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
        json={"purpose": "MAINTENANCE", "operations": ["artifacts/expire"]},
    )
    assert issued.status_code == 201, issued.text
    headers = {
        "Authorization": "Bearer " + issued.json()["data"]["token"],
        "Idempotency-Key": str(uuid4()),
    }
    target = "/internal/v1/maintenance/artifacts/expire"
    # Even if an old attempt was created long ago and is terminal, the retention task must skip its
    # artifacts as long as the server recorded no finish time.
    # Creation time, client time, and lease time cannot replace the server-recorded finish time.
    unknown = await c.post(target, json={"workspaceId": ws, "limit": 100}, headers=headers)
    assert unknown.status_code == 200 and unknown.json()["data"]["processedCount"] == 0
    await run_orm_transaction(
        alias,
        lambda: attempts.update(
            finished_at_value=now() - timedelta(days=days) + timedelta(minutes=1),
            has_finished_at=True,
        ),
        lock_installation=True,
    )
    headers["Idempotency-Key"] = str(uuid4())
    recent = await c.post(target, json={"workspaceId": ws, "limit": 100}, headers=headers)
    assert recent.json()["data"]["processedCount"] == 0
    await run_orm_transaction(
        alias,
        lambda: attempts.update(
            finished_at_value=now() - timedelta(days=days) - timedelta(minutes=1),
            has_finished_at=True,
        ),
        lock_installation=True,
    )
    headers["Idempotency-Key"] = str(uuid4())
    first = await c.post(target, json={"workspaceId": ws, "limit": 100}, headers=headers)
    assert first.status_code == 200, first.text
    assert first.json()["data"]["processedCount"] == 2
    assert (await c.post(target, json={"workspaceId": ws, "limit": 100}, headers=headers)).json()[
        "data"
    ] == first.json()["data"]
    assert (await c.get(path)).status_code == 410
    attempt = await run_orm_transaction(alias, attempts.get)
    assert attempt.outcome == outcome and attempt.facts["evidence"] == "INCOMPLETE"
    await run_orm_transaction(
        alias, lambda: member.update(role="OWNER", status="REMOVED"), lock_installation=True
    )
    assert (await c.get(path)).status_code == 403


async def test_report_retains_queued_cases_without_inventing_passing_attempts(site):
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    jobs = await queued_browser_jobs(c, db, ws, 2)
    alias = orm_alias(db.settings)
    run_id = await run_orm_transaction(
        alias, lambda: JobRow.objects.using(alias).get(workspace_id=ws, business_id=jobs[0]).run_id
    )
    response = await c.get(f"/api/v1/workspaces/{ws}/runs/{run_id}/report")
    assert response.status_code == 200, response.text
    report = response.json()["data"]
    assert report["run"]["state"] == "QUEUED"
    assert len(report["cases"]) == 2
    assert all(case["attempts"] == [] for case in report["cases"])
    assert report["gateNow"]["passed"] is False
    foreign = await workspace(c, key="foreign")
    assert (await c.get(f"/api/v1/workspaces/{foreign}/runs/{run_id}/report")).status_code == 404
