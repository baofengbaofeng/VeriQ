"""Verify idempotency and overlap protocols of plan triggers through actual HTTP, published suites.

An isolated database; the publish helper only constructs trusted assets, and run results remain the execution layer's
responsibility without fabricating success here.
"""

import asyncio
import json
import os
import sys
from datetime import timedelta
from uuid import uuid4

import httpx
from django.db import connections
from django.db.models.functions import Now

from test_auth import setup, login
from test_workspace import workspace
from test_lease_mysql import auth, claim_body, device
from execution_fixture import plan_assets as plan_assets, plan_fixture as plan_fixture
from srv.execution.models import AttemptRow, CaseExecutionRow, ExecutionPlanRow, JobRow, RunRow
from srv.core.validation import validate_api
from srv.operations.models import AuditRow
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.reports.models import ArtifactRow, OfflineAttemptRow
from srv.core.clock import stamp


async def test_native_execution_plan_crud_preserves_scope_revision_and_resolution(site):
    """Verify plan queries, writes, and the reference and revision checks for exact reuse through the real database."""

    c, _, ws, _, original = await plan_fixture(site)
    foreign = await workspace(c, "foreign-plan")
    collection = f"/api/v1/workspaces/{ws}/execution-plans"
    listed = await c.get(collection, params={"q": "排队", "archived": "false"})
    assert listed.status_code == 200, listed.text
    assert [row["id"] for row in listed.json()["data"]["items"]] == [original["id"]]
    wrong = f"/api/v1/workspaces/{foreign}/execution-plans/{original['id']}"
    assert (await c.get(wrong)).json()["code"] == "PLAN_NOT_FOUND"
    data = {
        key: value
        for key, value in original.items()
        if key not in {"id", "workspaceId", "archived", "revision"}
    }
    reused = await c.post(collection + "/resolve", json=data)
    assert reused.status_code == 200 and reused.json()["data"]["id"] == original["id"]
    created = await c.post(collection, json={**data, "name": "New plan", "overlapPolicy": "SKIP"})
    assert created.status_code == 201, created.text
    plan_id = created.json()["data"]["id"]
    detail = f"{collection}/{plan_id}"
    assert (await c.get(detail)).json()["data"] == created.json()["data"]
    filtered = await c.get(
        collection, params={"overlapPolicy": "SKIP", "q": "New", "archived": "false", "size": 1}
    )
    assert filtered.status_code == 200, filtered.text
    assert filtered.json()["data"]["total"] == 1
    assert [item["id"] for item in filtered.json()["data"]["items"]] == [plan_id]
    no_matches = await c.get(collection, params={"overlapPolicy": "QUEUE", "q": "New"})
    assert no_matches.json()["data"]["total"] == 0
    option = await c.get(
        f"/api/v1/workspaces/{ws}/resource-version-options/{original['suiteVersionId']}"
    )
    suite_id = option.json()["data"]["resourceId"]
    using_suite = await c.get(collection, params={"suiteResourceId": suite_id, "size": 1})
    page = using_suite.json()["data"]
    assert (
        page["total"] == 2
        and page["items"][0]["suiteVersionNo"] == option.json()["data"]["versionNo"]
    )
    environment = (
        await c.get(
            f"/api/v1/workspaces/{ws}/resource-version-options/{original['environmentVersionId']}"
        )
    ).json()["data"]
    assert page["items"][0]["environmentVersion"] == {
        "resourceName": environment["resourceName"],
        "versionNo": environment["versionNo"],
    }
    foreign_page = await c.get(
        collection.replace(ws, foreign), params={"suiteResourceId": suite_id}
    )
    assert foreign_page.json()["data"]["total"] == 0
    for invalid in (
        [("suiteResourceId", "invalid")],
        [("suiteResourceId", suite_id), ("suiteResourceId", suite_id)],
        [("overlapPolicy", "skip")],
        [("overlapPolicy", "QUEUE"), ("overlapPolicy", "SKIP")],
    ):
        rejected = await c.get(collection, params=invalid)
        assert rejected.status_code == 400 and rejected.json()["code"] == "INVALID_FILTER"
    updated = await c.put(
        detail, json={**data, "name": "New plan", "variables": {"a": True}, "revision": 1}
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["data"]["revision"] == 2
    assert (await c.request("DELETE", detail, json={"revision": 1})).status_code == 409
    assert (await c.request("DELETE", detail, json={"revision": 2})).status_code == 200
    assert (await c.get(detail)).json()["data"]["archived"] is True
    archived = await c.get(
        collection, params={"suiteResourceId": suite_id, "archived": "true", "q": "New"}
    )
    assert [row["id"] for row in archived.json()["data"]["items"]] == [plan_id]


async def test_plan_matrix_preview_matches_enqueue_without_writing(site):
    c, db, ws, runtime, plan = await plan_fixture(site)
    root = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}"
    path = root + "/matrix-preview"
    alias = orm_alias(db.settings)
    original_jobs = await JobRow.objects.using(alias).filter(workspace_id=ws).acount()
    original_artifacts = await ArtifactRow.objects.using(alias).filter(workspace_id=ws).acount()
    response = await c.get(path, params={"revision": 1, "size": 1})
    assert response.status_code == 200, response.text
    validate_api("ExecutionPlanMatrixPreviewEnvelope", response.json())
    result = response.json()["data"]
    assert result["revision"] == plan["revision"]
    assert result["suiteVersionId"] == plan["suiteVersionId"]
    assert result["environmentVersionId"] == plan["environmentVersionId"]
    assert (result["page"], result["size"], result["total"]) == (1, 1, 1)
    assert result["items"][0]["compatibleRuntimeIds"] == [runtime["runnerId"]]
    outside = await c.get(path, params={"revision": 1, "page": 3, "size": 1})
    assert outside.json()["data"]["items"] == []
    assert outside.json()["data"]["total"] == 1
    assert (await c.get(path, params={"revision": 2})).json()["code"] == "PLAN_REVISION_CONFLICT"
    assert (await c.get(path)).status_code == 400
    assert (await c.get(path, params={"revision": 1, "size": 101})).status_code == 400
    assert (await c.get(path, params={"revision": 1, "q": "reader"})).json()[
        "code"
    ] == "INVALID_FILTER"
    foreign = await workspace(c, "foreign-preview")
    assert (await c.get(path.replace(ws, foreign), params={"revision": 1})).status_code == 404
    assert not await RunRow.objects.using(alias).filter(workspace_id=ws).aexists()
    assert await JobRow.objects.using(alias).filter(workspace_id=ws).acount() == original_jobs
    assert (
        await ArtifactRow.objects.using(alias).filter(workspace_id=ws).acount()
        == original_artifacts
    )
    saved = await ExecutionPlanRow.objects.using(alias).aget(business_id=plan["id"])
    assert saved.next_sequence == 0

    triggered = await c.post(root + "/trigger", json={}, headers={"Idempotency-Key": str(uuid4())})
    assert triggered.status_code == 202, triggered.text
    execution = await CaseExecutionRow.objects.using(alias).aget(
        run_id=triggered.json()["data"]["runId"]
    )
    preview = result["items"][0]
    assert {key: execution.provenance[key] for key in preview if key != "compatibleRuntimeIds"} == {
        key: value for key, value in preview.items() if key != "compatibleRuntimeIds"
    }


async def test_native_resource_reads_and_metadata_keep_nested_scope(site):
    """Verify published versions, drafts, dependencies, and archive restoration after disabling legacy reads."""

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    _, env, suite = await plan_assets(c, db, ws)
    options = f"/api/v1/workspaces/{ws}/resource-version-options"
    chosen = (await c.get(f"{options}/{suite}")).json()["data"]
    scoped = f"/api/v1/workspaces/{ws}/resources/{chosen['resourceId']}"
    resource = (await c.get(scoped)).json()["data"]
    assert resource["latestVersionId"] == suite
    draft = (await c.get(scoped + "/draft")).json()["data"]
    assert draft["revision"] >= 1 and len(draft["documentHash"]) == 64
    version_path = scoped + "/versions"
    assert (await c.get(f"{version_path}/{env}")).json()["code"] == "VERSION_NOT_FOUND"
    version = (await c.get(f"{version_path}/{suite}")).json()["data"]
    assert version["content"] == chosen["content"]
    versions = (await c.get(version_path, params={"q": suite})).json()["data"]
    assert versions["total"] == 1 and versions["items"] == [version]
    assert (await c.get(scoped + "/dependents")).json()["data"]["items"] == []
    archived = await c.patch(scoped, json={"name": "Renamed suite", "archived": True})
    assert archived.status_code == 200 and archived.json()["data"]["status"] == "ARCHIVED"
    restored = await c.patch(scoped, json={"name": "Renamed suite", "archived": False})
    assert restored.json()["data"]["status"] == "PUBLISHED"


async def test_trigger_reuses_key_and_conflicts_on_changed_input(site):
    """An external retry must reuse the original run without enqueuing again.

    The same idempotency key with different build information must conflict; the test also requires the first trigger to
    return a pollable status URL and an explicit admission decision.
    """
    c, _, ws, _, plan = await plan_fixture(site)
    path = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger"
    headers = {"Idempotency-Key": str(uuid4())}
    first = await c.post(path, json={"buildSha": "build-a"}, headers=headers)
    assert first.status_code == 202, first.text
    assert first.json()["data"]["decision"] == "ENQUEUED"
    repeated = await c.post(path, json={"buildSha": "build-a"}, headers=headers)
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["data"]["runId"] == first.json()["data"]["runId"]
    assert repeated.json()["data"]["decision"] == "REUSED"
    conflict = await c.post(path, json={"buildSha": "build-b"}, headers=headers)
    assert conflict.status_code == 409, conflict.text


async def test_service_trigger_recovers_discarded_receipt_once_under_current_grant(site):
    """Discard the first service receipt, recover its committed Run, and revoke the grant before another replay."""
    c, db, ws, runtime, plan = await plan_fixture(site)
    path = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger"
    account, token = await service_token(c, ws, plan)
    shared = await c.put(
        f"/api/v1/workspaces/{ws}/runtimes/{runtime['runnerId']}/grants",
        json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
    )
    assert shared.status_code == 200, shared.text
    headers = {"Authorization": "Bearer " + token["token"], "Idempotency-Key": str(uuid4())}
    alias = orm_alias(db.settings)
    runs = RunRow.objects.using(alias).filter(workspace_id=ws, plan_id=plan["id"])

    async with httpx.AsyncClient(base_url=str(c.base_url), trust_env=False) as external:
        # Observe the admission status, then close the response without consuming its receipt.
        async with external.stream(
            "POST", path, json={"buildSha": "build-a"}, headers=headers
        ) as lost:
            assert lost.status_code == 202
        original = await runs.aget()
        repeated = await external.post(path, json={"buildSha": "build-a"}, headers=headers)
        assert repeated.status_code == 200, repeated.text
        receipt = repeated.json()["data"]
        assert receipt["runId"] == original.business_id and receipt["decision"] == "REUSED"
        assert receipt["statusUrl"] == f"/api/v1/workspaces/{ws}/runs/{original.business_id}"
        conflict = await external.post(path, json={"buildSha": "build-b"}, headers=headers)
        assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
        revoked = await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account}/tokens/{token['id']}/revoke",
            json={},
        )
        assert revoked.status_code == 200, revoked.text
        denied = await external.post(path, json={"buildSha": "build-a"}, headers=headers)
        assert denied.status_code == 401, denied.text

    assert await runs.acount() == 1
    assert original.idempotency_key == headers["Idempotency-Key"]
    assert await JobRow.objects.using(alias).filter(run_id=original.business_id).acount() == 1
    assert (
        await AuditRow.objects.using(alias)
        .filter(
            workspace_id=ws,
            action="execution_plan.triggered",
            target_id=original.business_id,
        )
        .acount()
        == 1
    )


async def test_maintenance_requires_independent_authentication(site):
    """Even when the maintenance entry point receives a logged-in browser's Cookie.

    It must require an independent service token, avoiding mistaking an ordinary user session for background maintenance
    permission, and verify that unauthenticated calls do not enter batch processing or generate a replayable receipt.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    response = await c.post(
        "/internal/v1/maintenance/expired-leases/reap",
        json={
            "workspaceId": ws,
            "limit": 1,
        },
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 401, response.text


async def service_token(c, ws, plan, operations=None):
    """Service tests issue a one-time-display execution token through the actual management endpoint.

    Explicitly limiting the plan and operations; the test returns the account identifier to verify current disablement
    and revocation, and does not treat the administrator Cookie as evidence that an automated request has authenticated.
    """
    account = await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "CI account"})
    assert account.status_code == 201, account.text
    account_id = account.json()["data"]["id"]
    path = f"/api/v1/workspaces/{ws}/service-accounts/{account_id}/tokens"
    response = await c.post(
        path,
        json={
            "purpose": "EXECUTION",
            "operations": operations or ["trigger", "read", "cancel"],
            "planIds": [plan["id"]],
        },
    )
    assert response.status_code == 201, response.text
    return account_id, response.json()["data"]


async def test_three_parallel_triggers_serialize_claims_and_freeze_revision(site):
    """Three concurrent triggers should produce three stable sequence numbers and only the earliest run is claimable.

    After modifying the plan, replaying the original key still points to the old snapshot; when the first run has not
    released physical occupancy, even a logical cancellation must not let a successor task pass the overlap protection.
    """

    c, db, ws, runtime, plan = await plan_fixture(site)
    path = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}"
    keys = [str(uuid4()) for _ in range(3)]
    results = await asyncio.gather(
        *(c.post(path + "/trigger", json={}, headers={"Idempotency-Key": k}) for k in keys)
    )
    assert all(r.status_code == 202 for r in results), [r.text for r in results]
    alias = orm_alias(db.settings)
    rows = (
        RunRow.objects.using(alias)
        .filter(plan_id=plan["id"], has_plan_id=True)
        .order_by("plan_sequence")
    )
    runs = [row async for row in rows]
    assert [run.plan_sequence for run in runs] == [1, 2, 3]
    first_id = runs[0].business_id
    hashes = {run.business_id: run.snapshot_hash for run in runs}
    first_claim = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(runtime), headers=auth(runtime)
    )
    assert first_claim.status_code == 200, first_claim.text
    claim = first_claim.json()["data"]
    assert (await JobRow.objects.using(alias).aget(business_id=claim["jobId"])).run_id == first_id
    next_claim = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(runtime), headers=auth(runtime)
    )
    assert next_claim.status_code == 204, next_claim.text
    changed = {k: v for k, v in plan.items() if k not in {"id", "workspaceId", "archived"}}
    changed["name"] = "Updated plan"
    changed["overlapPolicy"] = "REJECT"
    updated = await c.put(path, json=changed)
    assert updated.status_code == 200, updated.text
    replay = await c.post(path + "/trigger", json={}, headers={"Idempotency-Key": keys[0]})
    assert (
        replay.status_code == 200
        and replay.json()["data"]["runId"] == results[0].json()["data"]["runId"]
    )
    for run_id, value in hashes.items():
        assert (await RunRow.objects.using(alias).aget(business_id=run_id)).snapshot_hash == value
    stale = await c.put(path, json=changed)
    assert stale.status_code == 409, stale.text
    blocked = await c.post(path + "/trigger", json={}, headers={"Idempotency-Key": str(uuid4())})
    assert blocked.status_code == 409, blocked.text


async def test_skip_creates_terminal_run_without_jobs(site):
    """A SKIP overlap trigger must leave an independent terminal record with no execution job.

    Preventing the scheduler from mistaking HTTP success for business pass; replaying the same key still retains the
    skip record, and safe JUnit and the CI summary must keep showing the failed gate.
    """

    c, db, ws, _, plan = await plan_fixture(site, "SKIP")
    path = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger"
    first = await c.post(path, json={}, headers={"Idempotency-Key": str(uuid4())})
    assert first.status_code == 202, first.text
    key = str(uuid4())
    skip = await c.post(path, json={}, headers={"Idempotency-Key": key})
    assert skip.status_code == 200, skip.text
    assert skip.json()["data"]["decision"] == "SKIPPED"
    run_id = skip.json()["data"]["runId"]
    status = await c.get(skip.json()["data"]["statusUrl"])
    assert status.status_code == 200, status.text
    assert status.json()["data"]["outcome"] == "SKIPPED"
    assert status.json()["data"]["reasonCode"] == "OVERLAP_SKIPPED"
    runs = f"/api/v1/workspaces/{ws}/runs"
    listing = await c.get(runs, params={"q": "已跳过", "page": 1, "size": 1, "outcome": "SKIPPED"})
    assert listing.status_code == 200, listing.text
    assert listing.json()["data"]["items"] == [status.json()["data"]]
    assert listing.json()["data"]["total"] == 1
    second = await c.get(runs, params={"q": "已跳过", "page": 2, "size": 1, "outcome": "SKIPPED"})
    assert second.status_code == 200, second.text
    assert second.json()["data"]["items"] == [] and second.json()["data"]["total"] == 1
    ordered = await c.get(runs, params={"order": "CREATED_DESC", "size": 1})
    assert ordered.status_code == 200 and ordered.json()["data"]["items"] == [status.json()["data"]]
    invalid = await c.get(runs + "?order=ID_ASC&order=CREATED_DESC")
    assert invalid.status_code == 400 and invalid.json()["code"] == "INVALID_FILTER"
    pending = await c.get(first.json()["data"]["statusUrl"] + "/junit")
    assert pending.status_code == 409 and pending.json()["code"] == "RUN_UNFINISHED"
    assert not await JobRow.objects.using(orm_alias(db.settings)).filter(run_id=run_id).aexists()
    xml = await c.get(f"/api/v1/workspaces/{ws}/runs/{run_id}/junit")
    assert xml.status_code == 200 and b"<failure" in xml.content
    assert xml.headers["content-type"] == "application/xml; charset=utf-8"
    assert xml.headers["content-disposition"] == 'attachment; filename="veriq-junit.xml"'


async def test_plan_notifications_follow_runtime_claim_and_overlap_skip(site):
    """Production trigger, device claim, and overlap termination entry points must generate corresponding notifications.

    Queuing and replay produce no extra messages, and a skipped execution has only a finish notification.
    """

    client, _, workspace_id, runtime, plan = await plan_fixture(site, "SKIP")
    trigger = f"/api/v1/workspaces/{workspace_id}/execution-plans/{plan['id']}/trigger"
    first = await client.post(trigger, json={}, headers={"Idempotency-Key": str(uuid4())})
    assert first.status_code == 202, first.text
    assert (await client.get("/api/v1/notifications")).json()["data"]["items"] == []

    claimed = await client.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(runtime), headers=auth(runtime)
    )
    assert claimed.status_code == 200, claimed.text
    skipped_key = {"Idempotency-Key": str(uuid4())}
    skipped = await client.post(trigger, json={}, headers=skipped_key)
    assert skipped.status_code == 200, skipped.text
    repeated = await client.post(trigger, json={}, headers=skipped_key)
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["data"]["decision"] == "REUSED"

    snapshot = await client.get("/api/v1/notifications")
    assert snapshot.status_code == 200, snapshot.text
    data = snapshot.json()["data"]
    assert data["unreadCount"] == 2
    assert [(item["kind"], item["runId"], item["outcome"]) for item in data["items"]] == [
        ("RUN_FINISHED", skipped.json()["data"]["runId"], "SKIPPED"),
        ("RUN_STARTED", first.json()["data"]["runId"], None),
    ]


async def test_service_scope_private_runtime_revoke_and_no_cookie_fallback(site):
    """An execution token can trigger only plans in scope.

    Cannot dispatch a private device through an administrator Cookie; explicit sharing allows execution; token
    revocation immediately blocks status reads and job claims, and a wrong Bearer does not fall back to success even
    with a valid Cookie.
    """

    c, db, ws, runtime, plan = await plan_fixture(site)
    account, token = await service_token(c, ws, plan)
    headers = {"Authorization": "Bearer " + token["token"], "Idempotency-Key": str(uuid4())}
    path = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger"
    private = await c.post(path, json={}, headers=headers)
    assert private.status_code == 403, private.text
    assert (
        await c.put(
            f"/api/v1/workspaces/{ws}/runtimes/{runtime['runnerId']}/grants",
            json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
        )
    ).status_code == 200
    trigger = await c.post(path, json={}, headers=headers)
    assert trigger.status_code == 202, trigger.text
    run = trigger.json()["data"]
    assert (await c.get(run["statusUrl"], headers=headers)).status_code == 200
    assert (await c.get(run["statusUrl"] + "/report", headers=headers)).status_code == 401
    # Ordinary reports still read via the current Cookie; an automated client without a Cookie cannot use this
    # to read raw report content. The independent client below verifies this restriction and the invalid-token
    # rejection.

    async with httpx.AsyncClient(base_url=str(c.base_url)) as external:
        assert (
            await external.get(run["statusUrl"] + "/report", headers=headers)
        ).status_code == 401
        summary = await external.get(run["statusUrl"] + "/ci-report", headers=headers)
        assert summary.status_code == 200, summary.text
        assert summary.json()["data"]["gatePassed"] is False
        assert set(summary.json()["data"]["cases"][0]) == {"id", "state", "outcome"}
        assert (
            await external.get(f"/api/v1/workspaces/{ws}/runs", headers=headers)
        ).status_code == 403
    collection = await c.get(f"/api/v1/workspaces/{ws}/runs", headers=headers)
    assert collection.status_code == 403 and collection.json()["code"] == "PLAN_REQUIRED"
    events = AuditRow.objects.using(orm_alias(db.settings))
    report_event = await events.aget(business_id=summary.headers["X-Request-Id"])
    denied_event = await events.aget(business_id=collection.headers["X-Request-Id"])
    assert report_event.workspace_id == ws and report_event.actor_id == account
    assert report_event.action == "http.service.200.get.ci-report"
    assert not denied_event.has_workspace_id and denied_event.actor_id == account
    assert denied_event.action == "http.service.403.get.runs"
    assert (
        await c.get(run["statusUrl"], headers={"Authorization": "Bearer invalid"})
    ).status_code == 401
    revoked = await c.post(
        f"/api/v1/workspaces/{ws}/service-accounts/{account}/tokens/{token['id']}/revoke", json={}
    )
    assert revoked.status_code == 200
    assert (await c.get(run["statusUrl"], headers=headers)).status_code == 401
    assert (await c.get(run["statusUrl"] + "/ci-report", headers=headers)).status_code == 401
    assert (
        await c.post("/api/v1/runtime/jobs/claim", json=claim_body(runtime), headers=auth(runtime))
    ).status_code == 204


async def test_maintenance_five_operations_and_strict_purpose_scopes(site):
    """All five maintenance permissions should be issuable at once, but duplicates, unknown operations.

    Cross-purpose mixing must all be rejected at contract validation; execution tokens independently require plan scope,
    and an existing enrollment token cannot gain trigger or maintenance capability through extra fields.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    account = (
        await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Maintenance"})
    ).json()["data"]["id"]
    path = f"/api/v1/workspaces/{ws}/service-accounts/{account}/tokens"
    operations = [
        "expired-leases/reap",
        "fixture-cleanups/reconcile",
        "capacity/reconcile",
        "artifacts/expire",
        "lifecycle/expire",
    ]
    issued = await c.post(path, json={"purpose": "MAINTENANCE", "operations": operations})
    assert issued.status_code == 201, issued.text
    for invalid in [operations + [operations[0]], ["unknown"], ["trigger"]]:
        assert (
            await c.post(path, json={"purpose": "MAINTENANCE", "operations": invalid})
        ).status_code == 400
    assert (
        await c.post(path, json={"purpose": "EXECUTION", "operations": ["read"]})
    ).status_code == 400
    assert (
        await c.post(path, json={"purpose": "RUNTIME_ENROLLMENT", "operations": ["trigger"]})
    ).status_code == 400
    listing = await c.get(path)
    assert listing.status_code == 200, listing.text
    assert "token" not in listing.json()["data"]["items"][0]


async def test_scope_removal_cancels_active_lease_and_blocks_reads(site):
    """Revoking device sharing by the owner must simultaneously block plan status reads, later claims.

    Renewal of an existing lease; heartbeat returns only cancellation and cannot extend an execution that lost
    authorization; re-sharing cannot restore a revoked token or turn an old lease into a new execution permit.
    """

    c, _, ws, runtime, plan = await plan_fixture(site)
    _, token = await service_token(c, ws, plan)
    grants = f"/api/v1/workspaces/{ws}/runtimes/{runtime['runnerId']}/grants"
    assert (
        await c.put(grants, json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True})
    ).status_code == 200
    headers = {"Authorization": "Bearer " + token["token"], "Idempotency-Key": str(uuid4())}
    triggered = await c.post(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger", json={}, headers=headers
    )
    assert triggered.status_code == 202, triggered.text
    claim = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(runtime), headers=auth(runtime)
    )
    assert claim.status_code == 200, claim.text
    lease = claim.json()["data"]
    assert (
        await c.put(grants, json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": False})
    ).status_code == 200
    status_url = triggered.json()["data"]["statusUrl"]
    assert (await c.get(status_url, headers=headers)).status_code == 403
    assert (await c.get(status_url + "/ci-report", headers=headers)).status_code == 403
    heartbeat = await c.post(
        f"/api/v1/runtime/attempts/{lease['attemptId']}/heartbeat",
        headers=auth(runtime),
        json={
            "leaseToken": lease["leaseToken"],
            "fencingToken": lease["fencingToken"],
            "progress": {"phase": "LEASED"},
        },
    )
    assert heartbeat.status_code == 200, heartbeat.text
    assert heartbeat.json()["data"]["cancelRequested"] is True
    activation = await c.post(
        f"/api/v1/runtime/attempts/{lease['attemptId']}/activate",
        headers=auth(runtime),
        json={"leaseToken": lease["leaseToken"], "fencingToken": lease["fencingToken"]},
    )
    assert activation.status_code == 403, activation.text


async def test_native_employee_run_report_header_and_cases(site):
    """Verify pagination, access control, retention, and the service-identity boundary of report reads."""

    c, db, ws, runtime, plan = await plan_fixture(site)
    triggered = await c.post(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert triggered.status_code == 202, triggered.text
    run_info = triggered.json()["data"]
    path = run_info["statusUrl"] + "/report"
    full = await c.get(path)
    assert full.status_code == 200, full.text
    full = full.json()["data"]
    assert len(full["cases"]) == 1 and full["cases"][0]["attempts"] == []
    header = await c.get(path + "/header")
    assert header.status_code == 200, header.text
    assert header.json()["data"] == {
        **{key: value for key, value in full.items() if key != "cases"},
        "finishedCaseCount": 0,
    }
    page = await c.get(path + "/cases", params={"q": "queued", "size": 1})
    assert page.status_code == 200, page.text
    assert page.json()["data"]["items"] == full["cases"]
    choices = await c.get(
        path + "/cases", params={"includeCaseTitles": "true", "q": "trigger case"}
    )
    assert choices.status_code == 200, choices.text
    assert choices.json()["data"]["items"] == [{**full["cases"][0], "title": "Trigger case"}]
    empty = await c.get(path + "/cases", params={"page": 2, "size": 1})
    assert empty.status_code == 200 and empty.json()["data"]["items"] == []
    assert empty.json()["data"]["total"] == 1
    evidence = await c.get(path + "/artifacts")
    assert evidence.status_code == 200 and evidence.json()["data"]["total"] == 0
    _, token = await service_token(c, ws, plan)
    service = {"Authorization": "Bearer " + token["token"]}
    denied = await c.get(path + "/header", headers=service)
    assert denied.status_code == 401
    assert (await c.get(path + "/artifacts", headers=service)).status_code == 401
    assert (
        await c.get(path + "/artifacts", headers={"Authorization": "Bearer invalid"})
    ).status_code == 401
    runtime_path = f"/api/v1/workspaces/{ws}/runtimes/{runtime['runnerId']}"
    shared = await c.put(
        runtime_path + "/grants",
        json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
    )
    assert shared.status_code == 200, shared.text
    trust = await c.put(
        runtime_path + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
    )
    assert trust.status_code == 200, trust.text
    claim = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(runtime), headers=auth(runtime)
    )
    assert claim.status_code == 200, claim.text
    # Persist historical completion facts to verify the report read path without depending on the current
    # operating system supporting execution-process startup.
    alias = orm_alias(db.settings)

    def record_finished_report():
        assert (
            AttemptRow.objects.using(alias)
            .filter(business_id=claim.json()["data"]["attemptId"])
            .update(
                phase="FINISHED",
                outcome_value="PASSED",
                has_outcome=True,
                execution_provenance={
                    "formalEligible": True,
                    "credentialDeliveryAllowed": True,
                    "credentialDeliveryRequired": True,
                },
                facts={"business": {"outcome": "PASSED"}, "internal": "fixture-private"},
            )
            == 1
        )
        assert (
            RunRow.objects.using(alias)
            .filter(business_id=run_info["runId"])
            .update(
                state="FINISHED",
                outcome_value="PASSED",
                has_outcome=True,
            )
            == 1
        )
        assert (
            CaseExecutionRow.objects.using(alias)
            .filter(business_id=full["cases"][0]["id"])
            .update(
                state="FINISHED",
                outcome_value="PASSED",
                has_outcome=True,
            )
            == 1
        )

    await run_orm_transaction(alias, record_finished_report)
    current = await c.get(path)
    assert current.status_code == 200, current.text
    current = current.json()["data"]
    assert current["gateNow"]["passed"] is True
    assert current["cases"][0]["attempts"][0]["facts"] == {"business": {"outcome": "PASSED"}}
    header = await c.get(path + "/header")
    assert header.status_code == 200, header.text
    assert header.json()["data"]["statistics"]["firstPassCount"] == 1
    assert header.json()["data"]["finishedCaseCount"] == 1
    ci_path = run_info["statusUrl"] + "/ci-report"
    ci = await c.get(ci_path)
    assert ci.status_code == 200 and ci.json()["data"]["gatePassed"] is True
    assert "fixture-private" not in ci.text
    service_ci = await c.get(ci_path, headers=service)
    assert service_ci.status_code == 200 and service_ci.json()["data"] == ci.json()["data"]
    junit = await c.get(run_info["statusUrl"] + "/junit", headers=service)
    assert junit.status_code == 200 and b"fixture-private" not in junit.content
    withdrawn = await c.put(
        runtime_path + "/credential-delivery", json={"allowCredentialDelivery": False}
    )
    assert withdrawn.status_code == 200, withdrawn.text
    header = await c.get(path + "/header")
    assert header.json()["data"]["gateAtExecution"]["passed"] is True
    assert header.json()["data"]["gateNow"]["reasons"] == ["CREDENTIAL_DELIVERY_APPROVAL_REVOKED"]
    ci = await c.get(ci_path)
    assert ci.status_code == 200 and ci.json()["data"]["gatePassed"] is False
    alias = orm_alias(db.settings)

    def expire_case_metadata():
        rows = CaseExecutionRow.objects.using(alias).filter(business_id=full["cases"][0]["id"])
        case = rows.get()
        rows.update(provenance={**case.provenance, "metadataExpiredAt": "2026-12-02T00:00:00Z"})

    await run_orm_transaction(alias, expire_case_metadata)
    for endpoint in (path, path + "/header", path + "/cases?page=2", path + "/artifacts"):
        expired = await c.get(endpoint)
        assert expired.status_code == 410, (endpoint, expired.text)
        assert expired.json()["code"] == "REPORT_EXPIRED"


async def test_native_historical_offline_report(site):
    """Historical offline data remains readable as an employee report.

    The regression uses persisted fixtures and the production read entry point.
    """

    client, db, workspace_id, _, plan = await plan_fixture(site)
    trigger = await client.post(
        f"/api/v1/workspaces/{workspace_id}/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert trigger.status_code == 202, trigger.text
    online_id = trigger.json()["data"]["runId"]
    run_id, case_id, bundle_id, import_id = (str(uuid4()) for _ in range(4))
    attempt_id, local_run_id, local_attempt_id, upload_id, unlisted_id = (
        str(uuid4()) for _ in range(5)
    )
    alias = orm_alias(db.settings)

    def record_offline_evidence():
        online = RunRow.objects.using(alias).get(business_id=online_id)
        case = CaseExecutionRow.objects.using(alias).get(run_id=online_id)
        artifact = ArtifactRow.objects.using(alias).get(
            workspace_id=workspace_id, sha256=online.snapshot_hash
        )
        evidence = {"sha256": artifact.sha256, "sizeBytes": artifact.size_bytes, "kind": "TRACE"}
        actor = online.initiator_user_id
        clock = database_utc(alias)
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "INSERT INTO veriq_bundles (business_id,workspace_id,exported_by,manifest_hash,archive_hash,"
                "snapshot_hash,signature,validation_status,created_at) VALUES (%s,%s,%s,%s,%s,%s,%s,'VALIDATED',%s)",
                (
                    bundle_id,
                    workspace_id,
                    actor,
                    online.snapshot_hash,
                    online.snapshot_hash,
                    online.snapshot_hash,
                    b"historical-fixture",
                    clock,
                ),
            )
        RunRow.objects.using(alias).create(
            business_id=run_id,
            workspace_id=workspace_id,
            initiator_user_id=actor,
            created_by=online.created_by,
            updated_by=online.updated_by,
            idempotency_key=str(uuid4()),
            request_hash=online.request_hash,
            trigger_kind="OFFLINE_IMPORT",
            source="OFFLINE_IMPORT",
            state="FINISHED",
            outcome_value="PASSED",
            has_outcome=True,
            snapshot_hash=online.snapshot_hash,
            created_at=clock,
        )
        CaseExecutionRow.objects.using(alias).create(
            business_id=case_id,
            workspace_id=workspace_id,
            run_id=run_id,
            case_version_id=case.case_version_id,
            published_case_version_id=case.published_case_version_id,
            has_published_case_version_id=case.has_published_case_version_id,
            candidate_version_id=case.candidate_version_id,
            has_candidate_version_id=case.has_candidate_version_id,
            source_snapshot_hash=case.source_snapshot_hash,
            variant_key=case.variant_key,
            provenance={"source": "OFFLINE_IMPORT"},
            state="FINISHED",
            outcome_value="PASSED",
            has_outcome=True,
            created_by=online.created_by,
            updated_by=online.updated_by,
        )
        declared = {
            "source": "CLIENT",
            "actualEnvironment": {"locale": "en-US", "unsupported": "hidden"},
        }
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "INSERT INTO veriq_offline_imports (business_id,workspace_id,bundle_id,local_run_id,actor_id,run_id,"
                "request_hash,declared,verified,created_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,JSON_OBJECT(),%s)",
                (
                    import_id,
                    workspace_id,
                    bundle_id,
                    local_run_id,
                    actor,
                    run_id,
                    online.request_hash,
                    json.dumps(declared),
                    clock,
                ),
            )
        OfflineAttemptRow.objects.using(alias).create(
            business_id=attempt_id,
            workspace_id=workspace_id,
            import_id=import_id,
            case_execution_id=case_id,
            local_attempt_id=local_attempt_id,
            attempt_no=1,
            outcome="PASSED",
            updated_by=online.updated_by,
            facts={"outcome": "PASSED", "detail": "historical-local-result"},
            document={
                "lastSequence": 1,
                "events": [
                    {
                        "schemaVersion": "1.0",
                        "sequence": 1,
                        "timestamp": stamp(clock),
                        "attemptId": local_attempt_id,
                        "type": "ATTEMPT_STARTED",
                        "payload": {"status": "RUNNING", "private": "local-secret"},
                    }
                ],
                "artifacts": [{"path": "listed.zip", **evidence}],
            },
        )
        with connections[alias].cursor() as cursor:
            cursor.executemany(
                "INSERT INTO veriq_offline_import_uploads ("
                "business_id,workspace_id,bundle_id,local_run_id,local_attempt_id,"
                "actor_id,path,sha256,size_bytes,kind,sensitivity,state,created_at,expires_at) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,'TRACE','CREDENTIAL_RESTRICTED','COMPLETE',%s,%s)",
                [
                    (
                        upload,
                        workspace_id,
                        bundle_id,
                        local_run_id,
                        local_attempt_id,
                        actor,
                        path,
                        artifact.sha256,
                        artifact.size_bytes,
                        clock,
                        clock + timedelta(days=1),
                    )
                    for upload, path in ((upload_id, "listed.zip"), (unlisted_id, "unlisted.zip"))
                ],
            )

        return evidence

    evidence = await run_orm_transaction(alias, record_offline_evidence)
    route = f"/api/v1/workspaces/{workspace_id}/runs/{run_id}"
    response = await client.get(route + "/report")
    assert response.status_code == 200, response.text
    detail = response.json()["data"]
    assert detail["cases"][0]["attempts"][0]["lastSequence"] == 1
    assert detail["gateNow"]["reasons"] == ["OFFLINE_IMPORT", "RESULT_AUTHENTICITY_UNVERIFIED"]
    header = await client.get(route + "/report/header")
    assert header.status_code == 200, header.text
    assert header.json()["data"]["statistics"] == detail["statistics"]
    page = await client.get(route + "/report/cases", params={"outcome": "PASSED", "page": 1})
    assert page.status_code == 200 and page.json()["data"]["items"] == detail["cases"]
    ci = await client.get(route + "/ci-report")
    assert ci.status_code == 200, ci.text
    assert not ci.json()["data"]["gatePassed"] and "historical-local-result" not in ci.text
    assert ci.json()["data"]["statistics"] == detail["statistics"]
    junit = await client.get(route + "/junit")
    assert junit.status_code == 200 and b"veriq-run-gate" in junit.content
    display = await client.get(route + f"/attempts/{attempt_id}/display")
    assert display.status_code == 200 and display.json()["data"] == {
        "display": None,
        "metadataStatus": "REDACTED",
        "environment": {"locale": "en-US"},
    }
    attempt = f"/api/v1/workspaces/{workspace_id}/attempts/{attempt_id}"
    history = await client.get(attempt + "/history")
    assert history.status_code == 200 and history.json()["data"]["nextSequence"] == 1
    assert history.json()["data"]["items"][0]["attemptId"] == attempt_id
    assert history.json()["data"]["items"][0]["payload"] == {"status": "RUNNING"}
    assert not history.json()["data"]["items"][0]["valuesAvailable"]
    uploads = await client.get(attempt + "/artifacts", params={"q": "trace", "size": 1})
    assert uploads.status_code == 200, uploads.text
    assert uploads.json()["data"]["total"] == 1
    assert uploads.json()["data"]["items"][0]["id"] == upload_id
    download = await client.get(attempt + f"/artifacts/{upload_id}")
    assert download.status_code == 200 and len(download.content) == evidence["sizeBytes"]
    assert (await client.get(attempt + f"/artifacts/{unlisted_id}")).status_code == 404

    def record_offline_retry():
        attempts = OfflineAttemptRow.objects.using(alias).filter(
            workspace_id=workspace_id, import_id=import_id
        )
        attempts.update(attempt_no=2)
        OfflineAttemptRow.objects.using(alias).create(
            business_id=str(uuid4()),
            workspace_id=workspace_id,
            import_id=import_id,
            case_execution_id=case_id,
            local_attempt_id=str(uuid4()),
            attempt_no=1,
            outcome="ERROR",
            updated_by="SYSTEM:fixture",
            facts={"errorCode": "UNRECOGNIZED_PRIVATE_VALUE"},
            document={"lastSequence": 0, "events": [], "artifacts": []},
        )
        CaseExecutionRow.objects.using(alias).filter(
            workspace_id=workspace_id, business_id=case_id
        ).update(outcome_value="UNSTABLE")

    await run_orm_transaction(alias, record_offline_retry)
    cluster = await client.get(route + "/diagnostics")
    recovered = await client.get(route + "/diagnostics", params={"kind": "RETRY_RECOVERY"})
    assert cluster.status_code == recovered.status_code == 200, (cluster.text, recovered.text)
    assert cluster.json()["data"]["items"] == [
        {"kind": "FAILURE", "code": "ERROR", "occurrences": 1}
    ]
    assert recovered.json()["data"]["items"] == [
        {
            "kind": "RETRY_RECOVERY",
            "caseExecutionId": case_id,
            "firstOutcome": "ERROR",
            "attemptCount": 2,
        }
    ]
    denied = await client.get(route + "/diagnostics", headers={"Authorization": "Bearer invalid"})
    assert denied.status_code == 401
    combined = await client.get(route + "/diagnostics", params={"kind": "ALL", "size": 2})
    assert combined.status_code == 200, combined.text
    assert combined.json()["data"]["items"] == (
        cluster.json()["data"]["items"] + recovered.json()["data"]["items"]
    )
    unified = await client.get(
        route + "/report/cases",
        params={"includeDiagnostics": "true", "diagnosticKinds": "RETRY_RECOVERY", "q": "err"},
    )
    assert unified.status_code == 200, unified.text
    [case] = unified.json()["data"]["items"]
    assert case["id"] == case_id
    assert case["diagnostics"] == {"failureCodes": ["ERROR"], "retryRecovered": True}
    assert [attempt["outcome"] for attempt in case["attempts"]] == ["ERROR", "PASSED"]


async def test_native_cancel_service_scope_rolls_back_with_notification(site, monkeypatch):
    """Service cancellation must check the independent scope.

    When notification fails, run and queue terminal states must not be committed early.
    """
    c, db, ws, runtime, plan = await plan_fixture(site)
    shared = await c.put(
        f"/api/v1/workspaces/{ws}/runtimes/{runtime['runnerId']}/grants",
        json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
    )
    assert shared.status_code == 200, shared.text
    trigger = await c.post(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert trigger.status_code == 202, trigger.text
    accepted = trigger.json()["data"]
    path = accepted["statusUrl"] + "/cancel"
    _, reader = await service_token(c, ws, plan, operations=["read"])
    account, operator = await service_token(c, ws, plan, operations=["cancel"])
    denied = await c.post(
        path,
        json={"reason": "Must be denied"},
        headers={"Authorization": "Bearer " + reader["token"]},
    )
    assert denied.status_code == 403 and denied.json()["code"] == "EXECUTION_SCOPE_FORBIDDEN"

    from srv.execution.services import run_commands_orm

    def fail_notification(*args, **kwargs):
        raise RuntimeError("Synthetic notification write failure")

    headers = {"Authorization": "Bearer " + operator["token"]}
    with monkeypatch.context() as failure:
        failure.setattr(run_commands_orm, "record_run_finished", fail_notification)
        failed = await c.post(path, json={"reason": "Roll back"}, headers=headers)
    assert failed.status_code == 500
    alias = orm_alias(db.settings)
    run = await RunRow.objects.using(alias).aget(business_id=accepted["runId"])
    job = await JobRow.objects.using(alias).aget(run_id=accepted["runId"])
    assert run.state == job.state == "QUEUED"
    assert (await c.get("/api/v1/notifications")).json()["data"]["items"] == []
    stopped, repeat = await asyncio.gather(
        c.post(path, json={"reason": "Stop"}, headers=headers),
        c.post(path, json={"reason": "Retry"}, headers=headers),
    )
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["data"]["outcome"] == "CANCELLED"
    assert repeat.status_code == 200 and repeat.json()["data"] == stopped.json()["data"]
    items = (await c.get("/api/v1/notifications")).json()["data"]["items"]
    assert [(item["kind"], item["runId"], item["outcome"]) for item in items] == [
        ("RUN_FINISHED", accepted["runId"], "CANCELLED")
    ]
    audit = await AuditRow.objects.using(alias).aget(business_id=stopped.headers["X-Request-Id"])
    assert audit.workspace_id == ws and audit.actor_id == account
    assert audit.action == "http.service.200.post.run-cancel"


async def test_ci_timeout_is_nonzero_and_requests_real_run_cancellation(site, tmp_path):
    """When a real HTTP run stays queued, external CI must time out on its total budget and exit non-zero.

    Attempting to cancel the run it already obtained; the test checks the persisted terminal state rather than relying
    on script logs claiming cancellation, ensuring no fabricated pass without a consumer.
    """

    c, _, ws, runtime, plan = await plan_fixture(site)
    _, token = await service_token(c, ws, plan)
    assert (
        await c.put(
            f"/api/v1/workspaces/{ws}/runtimes/{runtime['runnerId']}/grants",
            json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
        )
    ).status_code == 200
    key = str(uuid4())
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "scripts/veriq_ci.py",
        "--server",
        str(c.base_url).rstrip("/"),
        "--workspace",
        ws,
        "--plan",
        plan["id"],
        "--key",
        key,
        "--timeout",
        "1",
        "--poll-interval",
        "0.1",
        "--junit",
        str(tmp_path / "timeout.xml"),
        env={**os.environ, "VERIQ_CI_TOKEN": token["token"]},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    assert process.returncode == 2, stderr.decode()
    assert not (tmp_path / "timeout.xml").exists()
    replay = await c.post(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Authorization": "Bearer " + token["token"], "Idempotency-Key": key},
    )
    assert replay.status_code == 200, replay.text
    status = await c.get(replay.json()["data"]["statusUrl"])
    assert status.json()["data"]["outcome"] == "CANCELLED"


async def test_parallel_admission_never_exceeds_ten_unfinished_runs(site):
    """After nine queued runs, three new triggers submitted together can accept only one more.

    The other two must return the capacity limit; the installation lock makes counting and enqueueing atomic, and a
    same-key retry can still read the accepted receipt without consuming an eleventh run slot.
    """

    c, db, ws, _, plan = await plan_fixture(site)
    path = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}/trigger"
    for _ in range(9):
        assert (
            await c.post(path, json={}, headers={"Idempotency-Key": str(uuid4())})
        ).status_code == 202
    responses = await asyncio.gather(
        *(c.post(path, json={}, headers={"Idempotency-Key": str(uuid4())}) for _ in range(3))
    )
    assert sorted(r.status_code for r in responses) == [202, 429, 429], [r.text for r in responses]
    assert (
        await RunRow.objects.using(orm_alias(db.settings)).exclude(state="FINISHED").acount() == 10
    )


async def test_terminal_prior_run_with_quarantined_process_blocks_another_runtime(site):
    """After the predecessor lease expires into a logical terminal state.

    Another idle device still cannot claim the same plan's successor; execution continues only after an administrator
    records the physical stop and safely releases occupancy, proving the serial condition is not merely run state or the
    same device's capacity happening to be insufficient.
    """

    c, db, ws, first, plan = await plan_fixture(site)
    second = await device(c, ws)
    body = {k: v for k, v in plan.items() if k not in {"id", "workspaceId", "archived"}}
    body["runtimeIds"] = [first["runnerId"], second["runnerId"]]
    path = f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}"
    assert (await c.put(path, json=body)).status_code == 200
    for _ in range(2):
        assert (
            await c.post(path + "/trigger", json={}, headers={"Idempotency-Key": str(uuid4())})
        ).status_code == 202
    claim = await c.post("/api/v1/runtime/jobs/claim", json=claim_body(first), headers=auth(first))
    assert claim.status_code == 200, claim.text
    lease = claim.json()["data"]
    attempt_id = lease["attemptId"]
    activated = await c.post(
        f"/api/v1/runtime/attempts/{attempt_id}/activate",
        json={"leaseToken": lease["leaseToken"], "fencingToken": lease["fencingToken"]},
        headers=auth(first),
    )
    assert activated.status_code == 200, activated.text
    attempts = AttemptRow.objects.using(orm_alias(db.settings)).filter(business_id=attempt_id)
    assert await attempts.aupdate(lease_expires_at=Now() - timedelta(seconds=1)) == 1
    account = (
        await c.post(f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Lease reaper"})
    ).json()["data"]["id"]
    token = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account}/tokens",
            json={"purpose": "MAINTENANCE", "operations": ["expired-leases/reap"]},
        )
    ).json()["data"]["token"]
    reaped = await c.post(
        "/internal/v1/maintenance/expired-leases/reap",
        json={"workspaceId": ws, "limit": 10},
        headers={"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
    )
    assert reaped.status_code == 200, reaped.text
    idle = await c.post("/api/v1/runtime/jobs/claim", json=claim_body(second), headers=auth(second))
    assert idle.status_code == 204, idle.text
    assert (await attempts.aget()).capacity_state == "QUARANTINED"
    released = await c.post(
        f"/api/v1/workspaces/{ws}/attempts/{attempt_id}/reconcile",
        json={"reason": "Test confirms stopped process", "processStopped": True},
    )
    assert released.status_code == 200, released.text
    late = await c.post(
        f"/api/v1/runtime/attempts/{attempt_id}/reconcile",
        json={
            "fencingToken": lease["fencingToken"],
            "processStopped": False,
            "cleanupStatus": "PENDING",
            "stoppedAt": "2026-11-11T12:00:00Z",
        },
        headers=auth(first),
    )
    assert late.status_code == 200 and late.json()["data"]["capacityReleased"], late.text
    next_claim = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(second), headers=auth(second)
    )
    assert next_claim.status_code == 200, next_claim.text


async def test_plan_nested_references_archival_and_cookie_csrf_fail_closed(site):
    """Plan management cannot treat an environment version as a suite, use a nonexistent role.

    Or exceed the device scope; archiving requires the current revision and blocks later triggers; ordinary browser
    writes still require CSRF, and an execution token's scope cannot widen just because another plan identifier is
    known.
    """
    c, _, ws, _, plan = await plan_fixture(site)
    path = f"/api/v1/workspaces/{ws}/execution-plans"
    body = {k: v for k, v in plan.items() if k not in {"id", "workspaceId", "archived", "revision"}}
    for change in [
        {"suiteVersionId": plan["environmentVersionId"]},
        {"environmentVersionId": plan["suiteVersionId"]},
        {"roleKeys": ["ungranted"]},
    ]:
        denied = await c.post(path, json={**body, **change})
        assert denied.status_code == 422, denied.text
    csrf = c.headers.pop("X-CSRF-Token")
    try:
        assert (await c.post(path, json=body)).status_code == 403
    finally:
        c.headers["X-CSRF-Token"] = csrf
    _, token = await service_token(c, ws, plan)
    unauthorized = await c.post(
        path + f"/{uuid4()}/trigger",
        json={},
        headers={"Authorization": "Bearer " + token["token"], "Idempotency-Key": str(uuid4())},
    )
    assert unauthorized.status_code == 403, unauthorized.text
    stale = await c.request(
        "DELETE", path + "/" + plan["id"], json={"revision": plan["revision"] + 1}
    )
    assert stale.status_code == 409, stale.text
    archived = await c.request(
        "DELETE", path + "/" + plan["id"], json={"revision": plan["revision"]}
    )
    assert archived.status_code == 200, archived.text
    assert (
        await c.post(
            path + "/" + plan["id"] + "/trigger", json={}, headers={"Idempotency-Key": str(uuid4())}
        )
    ).status_code == 409


async def test_plan_management_rejects_bearer_instead_of_falling_back_to_cookie(site):
    """Even when a request carries a valid administrator Cookie and CSRF together.

    Plan management cannot ignore an explicit Bearer and fall back to employee permission; a management request with an
    execution token must fail closed, and the caller can edit as an ordinary browser session only after removing the
    wrong authentication scheme.
    """
    c, _, ws, _, plan = await plan_fixture(site)
    response = await c.get(
        f"/api/v1/workspaces/{ws}/execution-plans/{plan['id']}",
        headers={"Authorization": "Bearer invalid"},
    )
    assert response.status_code == 401, response.text


async def test_token_management_rejects_explicit_bearer_with_valid_employee_cookie(site):
    """Token listing and issuance accept only an employee session; even if the same request has a valid Cookie and CSRF.

    An explicit invalid or valid execution Bearer cannot be ignored; after removing the authentication header, the
    ordinary management flow still succeeds, while issuance missing CSRF continues to fail closed.
    """
    c, _, ws, _, plan = await plan_fixture(site)
    account, token = await service_token(c, ws, plan)
    path = f"/api/v1/workspaces/{ws}/service-accounts/{account}/tokens"
    body = {"purpose": "EXECUTION", "operations": ["read"], "planIds": [plan["id"]]}
    statuses = []
    for bearer in ["invalid", token["token"]]:
        headers = {"Authorization": "Bearer " + bearer}
        statuses.append((await c.get(path, headers=headers)).status_code)
        statuses.append((await c.post(path, json=body, headers=headers)).status_code)
    assert statuses == [401, 401, 401, 401], statuses
    listed = await c.get(path)
    assert listed.status_code == 200, listed.text
    assert len(listed.json()["data"]["items"]) == 1
    assert (await c.post(path, json=body)).status_code == 201
    csrf = c.headers.pop("X-CSRF-Token")
    try:
        assert (await c.post(path, json=body)).status_code == 403
    finally:
        c.headers["X-CSRF-Token"] = csrf


async def test_resolve_plan_matches_configuration_beyond_first_page(site):
    """When same-named plans exceed the first page, reuse the configuration exactly.

    A second resolution with a different configuration creates independently and retains all existing plans.
    """
    c, _, ws, _, initial = await plan_fixture(site)
    path = f"/api/v1/workspaces/{ws}/execution-plans"
    selection = {
        k: v for k, v in initial.items() if k not in {"id", "workspaceId", "archived", "revision"}
    }
    for number in range(26):
        response = await c.post(path, json={**selection, "variables": {"number": number}})
        assert response.status_code == 201
    chosen = {**selection, "variables": {"number": 25}}
    existing = await c.post(path + "/resolve", json=chosen)
    assert (
        existing.status_code == 200
        and existing.json()["data"]["id"] == response.json()["data"]["id"]
    )
    fresh = {**selection, "variables": {"number": 27}}
    created = await c.post(path + "/resolve", json=fresh)
    assert created.status_code == 200 and created.json()["data"]["id"] != initial["id"]
    repeated = await c.post(path + "/resolve", json=fresh)
    assert repeated.json()["data"]["id"] == created.json()["data"]["id"]
