"""Verify workspace evidence against production authorization and real MySQL."""

import asyncio
import json
from datetime import timedelta
from uuid import uuid4

import pytest
import test_employee_oauth_http
from execution_fixture import plan_fixture
from test_mcp_asset_changes import approve, mcp_review_fixture
from test_mcp_execution_queries import mcp_queries
from test_workspace import client, new_member, workspace

from srv.core.clock import now, stamp
from srv.execution.models import CaseExecutionRow, RunRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.quality import repair_context, system_logs
from srv.quality.git_mirror import GitMirrorFile
from srv.quality.models import RunLogPollRow, RunSystemLogRow
from srv.quality.system_log_sources import SystemLogSource
from srv.quality.system_log_worker import _active_runs, _prune, observe_run

oauth_fixture = test_employee_oauth_http.oauth_fixture
review_fixture = mcp_review_fixture


async def test_report_log_source_availability_for_a_viewer(site, tmp_path):
    """The empty log page exposes source availability only within the authorized workspace."""
    web, db, scope, _, plan = await plan_fixture(site)
    foreign = await workspace(web, "other-log-sources")
    root = f"/api/v1/workspaces/{scope}"
    triggered = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert triggered.status_code == 202, triggered.text
    logs = root + f"/runs/{triggered.json()['data']['runId']}/system-logs"
    connections = root + "/quality/evidence-connections"
    sources = root + "/quality/evidence-sources"
    db.settings.quality_evidence_https_origins = ["https://git.example"]
    db.settings.quality_log_roots = [str(tmp_path.resolve())]
    local = {
        "name": "Application logs",
        "kind": "LOCAL",
        "enabled": True,
        "settings": {"paths": [str(tmp_path.resolve() / "private.log")]},
    }
    assert (await web.post(connections.replace(scope, foreign), json=local)).status_code == 201
    await new_member(web, scope)
    async with client(web, "member@example.com") as viewer:

        async def check(expected):
            response = await viewer.get(logs)
            assert response.status_code == 200, response.text
            assert response.json()["data"] == {
                "items": [],
                "page": 1,
                "size": 25,
                "total": 0,
                "totalPages": 0,
                "sourceConfigured": expected,
                "availableLevels": [],
            }

        assert (await viewer.get(connections)).status_code == 403
        assert (await viewer.get(sources)).status_code == 403
        await check(False)
        git = {
            "name": "Repository",
            "kind": "GIT",
            "enabled": True,
            "settings": {
                "url": "https://git.example/app.git",
                "branch": "main",
                "role": "SOURCE",
                "auth": "NONE",
            },
        }
        created = await web.post(connections, json=git)
        assert created.status_code == 201, created.text
        await check(False)
        created = await web.post(connections, json=local)
        assert created.status_code == 201, created.text
        await check(True)
        path = connections + "/" + created.json()["data"]["id"]
        assert (
            await web.put(path, json={**local, "enabled": False, "revision": 1})
        ).status_code == 200
        await check(False)
        db.settings.quality_log_sources["legacy"] = SystemLogSource(
            kind="LOCAL", address=str(tmp_path / "legacy.log")
        )
        await check(False)
        change = {
            "revision": 0,
            "logSourceKey": "legacy",
            "sourceRepository": None,
            "knowledgeRepository": None,
        }
        assert (await web.put(sources, json=change)).status_code == 200
        await check(True)
        del db.settings.quality_log_sources["legacy"]
        await check(False)


async def test_correlated_logs_remain_bound_to_the_original_failure(
    oauth_deployment, site, tmp_path, monkeypatch
):
    web, db, scope, _, plan = await plan_fixture(site)
    owner = (await web.get("/api/v1/account")).json()["data"]["id"]
    foreign = await workspace(web, "external-evidence")
    logfile = tmp_path.resolve() / "service.jsonl"
    approved = SystemLogSource(kind="LOCAL", address=str(logfile))
    db.settings.quality_log_sources["local"] = approved
    source_url = "https://git.example/checkout"
    commit = "a" * 40
    db.settings.quality_git_mirrors[source_url] = str(tmp_path.resolve())

    async def mirrored(settings, url, reference, file):
        assert url == source_url and reference == commit and file == "README.md"
        return GitMirrorFile(
            commit, file, "b" * 64, "The checkout upstream uses the payments service."
        )

    monkeypatch.setattr(repair_context, "fetch_git_mirror_file", mirrored)
    root = f"/api/v1/workspaces/{scope}"
    config = root + "/quality/evidence-sources"
    assert (await web.get(config)).json()["data"]["revision"] == 0
    change = {
        "revision": 0,
        "sourceRepository": {"url": source_url, "ref": commit},
        "knowledgeRepository": {"url": "https://git.example/checkout-docs", "ref": "main"},
        "logSourceKey": "local",
    }
    bad = {
        **change,
        "sourceRepository": {"url": "https://secret@git.example/checkout", "ref": "main"},
    }
    assert (await web.put(config, json=bad)).status_code == 400
    saved = await web.put(config, json=change)
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["revision"] == 1
    assert (await web.put(config, json=change)).status_code == 409
    assert (await web.get(config.replace(scope, foreign))).json()["data"]["logSource"] is None
    response = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 202, response.text
    run_id = response.json()["data"]["runId"]
    path = root + f"/runs/{run_id}/system-logs"

    event = {
        "timestamp": stamp(now()),
        "veriqRunId": run_id,
        "level": "ERROR",
        "service": "checkout",
        "message": "Payment gateway unavailable",
    }
    logfile.write_text(
        "\n".join(
            json.dumps(value)
            for value in (
                {**event, "veriqRunId": str(uuid4()), "message": "private foreign line"},
                event,
                event,
            )
        )
        + "\n",
        encoding="utf-8",
    )
    captured = await web.post(path + "/collect", json={})
    assert captured.status_code == 200, captured.text
    assert captured.json()["data"] == {"matched": 1, "saved": 1}
    assert (await web.post(path + "/collect", json={})).json()["data"] == {"matched": 1, "saved": 0}
    logs = (await web.get(path, params={"q": "payment"})).json()["data"]
    assert logs["sourceConfigured"] is True
    assert logs["total"] == 1 and logs["items"][0]["message"] == event["message"]
    assert logs["availableLevels"] == ["ERROR"]
    selected = await web.get(path, params=[("levels", "WARN"), ("levels", "ERROR"), ("size", "1")])
    assert selected.status_code == 200
    assert selected.json()["data"]["items"] == logs["items"]
    missing = await web.get(path, params={"levels": "INFO", "q": "payment"})
    assert missing.status_code == 200
    assert missing.json()["data"]["total"] == 0
    assert missing.json()["data"]["availableLevels"] == ["ERROR"]
    assert (await web.get(path, params={"levels": ""})).status_code == 400
    assert "private foreign line" not in json.dumps(logs)
    assert (await web.get(path.replace(scope, foreign))).status_code == 404
    async with mcp_queries(
        web,
        db,
        oauth_deployment,
        owner,
        compiler_settings={"quality_log_sources": {"local": approved}},
    ) as call:
        inventory = await call("list_evidence_connections", workspaceId=scope, group="LOG")
        assert inventory["data"] == {"items": [], "page": 1, "size": 25, "total": 0}
        read = await call("list_run_system_logs", workspaceId=scope, runId=run_id, size=1)
        assert read["data"]["items"] == logs["items"]
        collected = await call("collect_run_system_logs", workspaceId=scope, runId=run_id)
        assert collected["data"] == {"matched": 1, "saved": 0}

    alias = orm_alias(db.settings)
    case = await CaseExecutionRow.objects.using(alias).aget(workspace_id=scope, run_id=run_id)
    await (
        CaseExecutionRow.objects.using(alias)
        .filter(pk=case.id)
        .aupdate(
            state="FINISHED",
            has_outcome=True,
            outcome_value="FAILED",
        )
    )
    defect = await web.post(
        root + "/test-defects",
        json={
            "requestId": str(uuid4()),
            "caseExecutionId": case.business_id,
            "title": "Checkout failure",
            "description": "Payment stopped",
        },
    )
    assert defect.status_code == 200, defect.text
    defect_id = defect.json()["data"]["id"]
    context = await web.get(root + f"/test-defects/{defect_id}/repair-context")
    assert context.status_code == 200, context.text
    assert context.json()["data"]["runId"] == run_id
    assert context.json()["data"]["logCount"] == 1
    assert "INSPECT_CORRELATED_LOGS" in context.json()["data"]["suggestedActions"]
    assert context.json()["data"]["repositoryEvidence"][0]["commit"] == commit
    async with mcp_queries(
        web,
        db,
        oauth_deployment,
        owner,
        compiler_settings={"quality_git_mirrors": db.settings.quality_git_mirrors},
    ) as call:
        result = await call("get_defect_repair_context", workspaceId=scope, defectId=defect_id)
        assert result["data"] == context.json()["data"]

    await new_member(web, scope, role="ADMIN")
    policy_path = root + "/role-policy"
    mirror_started, mirror_release = asyncio.Event(), asyncio.Event()

    async def pause_mirror(*args):
        mirror_started.set()
        await mirror_release.wait()
        return await mirrored(*args)

    monkeypatch.setattr(repair_context, "fetch_git_mirror_file", pause_mirror)
    async with client(web, "member@example.com") as admin:
        path_to_defect = root + f"/test-defects/{defect_id}/repair-context"
        waiting_for_mirror = asyncio.create_task(admin.get(path_to_defect))
        try:
            await asyncio.wait_for(mirror_started.wait(), 5)
            policy = (await web.get(policy_path)).json()["data"]
            policy["roles"]["ADMIN"].remove("manage_workspace")
            changed = await web.put(
                policy_path, json={"version": policy["version"], "roles": policy["roles"]}
            )
            assert changed.status_code == 200, changed.text
        finally:
            mirror_release.set()
            downgraded = await waiting_for_mirror
        assert downgraded.status_code == 200, downgraded.text
        assert downgraded.json()["data"]["repositoryEvidence"] == []
        assert downgraded.json()["data"]["sourceRepository"]["ref"] == commit

    runs = RunRow.objects.using(alias).filter(workspace_id=scope, business_id=run_id)
    await runs.aupdate(state="RUNNING")
    candidates = await run_orm_transaction(alias, lambda: _active_runs(alias, db.settings, after=0))
    assert [(workspace_id, identifier) for _, workspace_id, identifier in candidates] == [
        (scope, run_id)
    ]
    logfile.write_text(
        json.dumps({**event, "timestamp": stamp(now()), "message": "Periodic record"}) + "\n"
    )
    await observe_run(alias, db.settings, scope, run_id)
    stored = RunSystemLogRow.objects.using(alias).filter(workspace_id=scope, run_id=run_id)
    assert await stored.filter(created_by="SYSTEM:quality-system-logs").acount() == 1
    logfile.write_text(
        json.dumps({**event, "timestamp": stamp(now()), "message": "Expired periodic record"})
        + "\n"
    )
    await RunLogPollRow.objects.using(alias).filter(run_id=run_id).aupdate(next_due_at=now())
    await observe_run(alias, db.settings, scope, run_id)
    expired = stored.exclude(message="Periodic record")
    await expired.aupdate(
        created_at=now() - timedelta(days=db.settings.metadata_retention_days + 1)
    )
    assert (await web.get(path)).json()["data"]["total"] == 1
    monkeypatch.setattr("srv.quality.system_log_worker._PRUNE_BATCH", 1)
    for remaining in (1, 0):
        backlog = await run_orm_transaction(
            alias, lambda: _prune(alias, db.settings), lock_installation=True
        )
        assert backlog and await expired.acount() == remaining
    assert not await expired.aexists()

    reading, release = asyncio.Event(), asyncio.Event()

    async def paused(*args):
        reading.set()
        await release.wait()
        return []

    monkeypatch.setattr(system_logs, "collect_events", paused)
    pending = asyncio.create_task(web.post(path + "/collect", json={}))
    try:
        await asyncio.wait_for(reading.wait(), 5)
        cleared = await web.put(config, json={**change, "revision": 1, "logSourceKey": None})
        assert cleared.status_code == 200, cleared.text
    finally:
        release.set()
    assert (await pending).json()["code"] == "EVIDENCE_SOURCE_CONFLICT"
    remaining = (await web.get(path)).json()["data"]
    assert remaining["sourceConfigured"] is False and remaining["total"] == 1

    restored = await web.put(config, json={**change, "revision": 2})
    assert restored.status_code == 200, restored.text
    await stored.aupdate(created_at=now() - timedelta(days=db.settings.metadata_retention_days + 1))
    context_path = root + f"/test-defects/{defect_id}/repair-context"
    online = await web.get(context_path)
    assert online.status_code == 200, online.text
    assert "COLLECT_SYSTEM_LOGS" in online.json()["data"]["suggestedActions"]

    await runs.aupdate(source="OFFLINE_IMPORT", state="FINISHED")
    offline = await web.get(context_path)
    assert offline.status_code == 200, offline.text
    assert offline.json()["data"]["runId"] == run_id
    assert "COLLECT_SYSTEM_LOGS" not in offline.json()["data"]["suggestedActions"]


@pytest.mark.usefixtures("enable_mcp_review")
async def test_evidence_configuration_uses_mcp_web_approval(oauth_deployment, site):
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    scope = await workspace(web, "evidence-approval")
    path = f"/api/v1/workspaces/{scope}/quality/evidence-sources"
    change = {
        "revision": 0,
        "sourceRepository": {"url": "https://git.example/source", "ref": "main"},
        "knowledgeRepository": None,
        "logSourceKey": None,
    }
    db.settings.quality_evidence_https_origins = ["https://git.example"]
    managed = await web.post(
        path.replace("evidence-sources", "evidence-connections"),
        json={
            "name": "Managed workspace source",
            "enabled": False,
            "kind": "GIT",
            "settings": {
                "url": "https://git.example/managed.git",
                "branch": "release",
                "role": "SOURCE",
                "auth": "HTTPS_TOKEN",
            },
            "secret": "mcp-inventory-must-not-read-this",
        },
    )
    assert managed.status_code == 201, managed.text
    async with mcp_queries(web, db, oauth_deployment, owner["id"]) as call:
        inventory = await call("list_evidence_connections", workspaceId=scope, kind="GIT", size=1)
        projection = inventory["data"]["items"]
        assert projection == [managed.json()["data"]]
        assert projection[0]["credentialConfigured"] and "secret" not in projection[0]
        prepared = await call(
            "prepare_evidence_sources",
            workspaceId=scope,
            clientRequestId=str(uuid4()),
            change=change,
        )
        assert prepared.get("data"), prepared
        operation = prepared["data"]["operationId"]
        waiting = await call("commit_operation", workspaceId=scope, operationId=operation)
        assert waiting["error"]["code"] == "APPROVAL_REQUIRED"
        assert (await web.get(path)).json()["data"]["revision"] == 0
        await approve(web, scope, operation)
        applied = await call("commit_operation", workspaceId=scope, operationId=operation)
        assert applied.get("data"), applied
        receipt = applied["data"]["receipt"]
        assert receipt["revision"] == 1
        assert receipt == (await web.get(path)).json()["data"]
        replay = await call("commit_operation", workspaceId=scope, operationId=operation)
        assert replay["data"]["receipt"] == receipt
