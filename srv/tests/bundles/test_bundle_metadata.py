"""Preseed persisted bundle and report facts in an isolated database.

Verify current production read scope, retention period, and download projection.
"""

from datetime import timedelta
from hashlib import sha256
from uuid import uuid4

from httpx import AsyncClient, Response
from django.db import connections

from test_auth import login, setup
from test_workspace import workspace
from srv.core.clock import now, stamp
from srv.core.contracts import canonical_bytes
from bundle_fixture import seed_bundle, seed_offline_import
from srv.execution.models import CaseExecutionRow, RunRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.artifact_orm import store_native_artifact
from srv.reports.models import ArtifactRow, OfflineAttemptRow, OfflineImportUploadRow
from srv.workspaces.models import MemberRow


async def _owner(client: AsyncClient) -> str:
    assert (await setup(client)).status_code == 201
    assert (await login(client)).status_code == 200
    return _data(await client.get("/api/v1/account"))["id"]


def _data(response: Response) -> dict:
    assert response.status_code == 200
    body = response.json()
    assert response.headers["cache-control"] == "no-store"
    assert body["requestId"] == response.headers["x-request-id"]
    return body["data"]


async def test_saved_bundle_detail_expires_while_list_and_session_remain_available(site):
    """Through production endpoints, verify queries and workspace ownership of saved bundles.

    After an artifact expires, the catalog and the employee's current session remain accessible.
    """
    client, database = site
    user_id = await _owner(client)
    workspace_id = await workspace(client, "bundle-metadata")
    alias = orm_alias(database.settings)
    bundle = await run_orm_transaction(alias, lambda: seed_bundle(alias, workspace_id, user_id))
    expected = {
        "id": bundle.business_id,
        "workspaceId": workspace_id,
        "manifestSha256": bundle.manifest_hash,
        "snapshotSha256": bundle.snapshot_hash,
        "validationStatus": "VALIDATED",
        "createdAt": stamp(bundle.created_at),
    }
    route = f"/api/v1/workspaces/{workspace_id}/bundles"
    detail = f"{route}/{bundle.business_id}"
    page = {"items": [expected], "page": 1, "size": 25, "total": 1, "totalPages": 1}
    assert _data(await client.get(detail)) == expected
    assert _data(await client.get(route)) == page
    foreign = await workspace(client, "foreign-bundle")
    assert (
        await client.get(f"/api/v1/workspaces/{foreign}/bundles/{bundle.business_id}")
    ).status_code == 404

    await (
        ArtifactRow.objects.using(alias)
        .filter(workspace_id=workspace_id, sha256=bundle.archive_hash)
        .aupdate(expired_at=now() - timedelta(seconds=1), has_expired_at=True)
    )
    expired = await client.get(detail)
    assert expired.status_code == 410 and expired.json()["code"] == "BUNDLE_EXPIRED"
    assert _data(await client.get(route)) == page
    await (
        MemberRow.objects.using(alias).filter(workspace_id=workspace_id, user_id=user_id).adelete()
    )
    denied = await client.get(detail)
    assert denied.status_code == 403 and denied.json()["code"] == "WORKSPACE_FORBIDDEN"
    assert _data(await client.get("/api/v1/account"))["id"] == user_id


async def test_saved_offline_report_scopes_artifacts_and_keeps_gate_nonofficial(site):
    """Verify current report and artifact reads from synthetic persisted records.

    This includes the gate, arbitrary pages, download sandboxing, and cross-workspace denial.
    """
    client, database = site
    user_id = await _owner(client)
    workspace_id = await workspace(client, "stored-report")
    observed = now()
    run_id, case_id, version_id, attempt_id = (str(uuid4()) for _ in range(4))
    local_run_id, local_attempt_id, artifact_id = (str(uuid4()) for _ in range(3))
    earlier_id = str(uuid4())
    raw = b"<html>private offline evidence</html>"
    alias = orm_alias(database.settings)
    actor = f"USER:{user_id}"

    def seed_history():
        """Generate previously committed offline facts.

        Formal report and download access remains controlled by real employee permissions and
        physical associations.
        """
        bundle = seed_bundle(alias, workspace_id, user_id)
        request_hash = store_native_artifact(
            alias,
            workspace_id,
            canonical_bytes({"bundleId": bundle.business_id, "localRunId": local_run_id}),
            actor,
        )
        artifact_hash = store_native_artifact(alias, workspace_id, raw, actor, "text/html")
        RunRow.objects.using(alias).create(
            business_id=run_id,
            workspace_id=workspace_id,
            initiator_user_id=user_id,
            created_by=actor,
            updated_by=actor,
            idempotency_key=run_id,
            request_hash=request_hash,
            trigger_kind="OFFLINE_IMPORT",
            source="OFFLINE_IMPORT",
            state="FINISHED",
            outcome_value="PASSED",
            has_outcome=True,
            snapshot_hash=request_hash,
            created_at=observed,
        )
        CaseExecutionRow.objects.using(alias).create(
            business_id=case_id,
            workspace_id=workspace_id,
            run_id=run_id,
            case_version_id=version_id,
            candidate_version_id=version_id,
            has_candidate_version_id=True,
            source_snapshot_hash=bundle.snapshot_hash,
            variant_key=sha256(case_id.encode()).hexdigest(),
            provenance={"source": "OFFLINE_IMPORT", "title": "Archived cart case"},
            state="FINISHED",
            outcome_value="PASSED",
            has_outcome=True,
            created_by=actor,
            updated_by=actor,
        )
        imported = seed_offline_import(alias, bundle, user_id, run_id, local_run_id, request_hash)
        OfflineAttemptRow.objects.using(alias).create(
            business_id=attempt_id,
            workspace_id=workspace_id,
            import_id=imported.business_id,
            case_execution_id=case_id,
            local_attempt_id=local_attempt_id,
            attempt_no=1,
            outcome="PASSED",
            facts={"outcome": "PASSED"},
            updated_by=actor,
            document={
                "lastSequence": 0,
                "events": [],
                "artifacts": [
                    {
                        "path": "report_earlier.html",
                        "sha256": artifact_hash,
                        "sizeBytes": len(raw),
                        "kind": "HTML",
                    },
                    {
                        "path": "report.html",
                        "sha256": artifact_hash,
                        "sizeBytes": len(raw),
                        "kind": "HTML",
                    },
                ],
            },
        )
        with connections[alias].cursor() as cursor:
            cursor.executemany(
                "INSERT INTO veriq_offline_import_uploads "
                "(business_id, workspace_id, bundle_id, local_run_id, local_attempt_id, actor_id, path, "
                "sha256, size_bytes, kind, sensitivity, state, created_at, expires_at, created_by, updated_by) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, 'HTML', "
                "'CREDENTIAL_RESTRICTED', 'COMPLETE', %s, %s, %s, %s)",
                [
                    (
                        upload_id,
                        workspace_id,
                        bundle.business_id,
                        local_run_id,
                        local_attempt_id,
                        user_id,
                        path,
                        artifact_hash,
                        len(raw),
                        observed,
                        observed + timedelta(days=1),
                        actor,
                        actor,
                    )
                    for upload_id, path in (
                        (artifact_id, "report.html"),
                        (earlier_id, "report_earlier.html"),
                        (str(uuid4()), "unlisted.html"),
                    )
                ],
            )

    await run_orm_transaction(alias, seed_history, lock_installation=True)

    base = f"/api/v1/workspaces/{workspace_id}"
    report = _data(await client.get(f"{base}/runs/{run_id}/report"))
    assert (report["run"]["source"], report["run"]["outcome"]) == ("OFFLINE_IMPORT", "PASSED")
    assert not report["gateAtExecution"]["passed"] and not report["gateNow"]["passed"]
    assert report["cases"][0]["attempts"][0]["id"] == attempt_id
    path = f"{base}/attempts/{attempt_id}/artifacts"
    files = _data(await client.get(path))
    assert files["total"] == 2 and files["items"][0]["sensitivity"] == "CREDENTIAL_RESTRICTED"
    run_files = f"{base}/runs/{run_id}/report/artifacts"
    by_id = {file["id"]: file for file in files["items"]}
    for page, upload_id in ((1, earlier_id), (2, artifact_id)):
        run_evidence = _data(await client.get(run_files, params={"page": page, "size": 1}))
        assert run_evidence["total"] == 2
        assert run_evidence["items"] == [
            {**by_id[upload_id], "caseExecutionId": case_id, "attemptNo": 1}
        ]
    labeled = _data(await client.get(run_files, params={"includeLabels": "true"}))
    assert [(item["filename"], item["caseTitle"]) for item in labeled["items"]] == [
        ("report_earlier.html", "Archived cart case"),
        ("report.html", "Archived cart case"),
    ]
    report_cases = f"{base}/runs/{run_id}/report/cases"
    options = _data(
        await client.get(report_cases, params={"includeCaseTitles": "true", "q": "archived cart"})
    )
    assert [(case["id"], case["title"]) for case in options["items"]] == [
        (case_id, "Archived cart case")
    ]
    assert (
        _data(await client.get(report_cases, params={"includeCaseTitles": "true", "q": "absent"}))[
            "total"
        ]
        == 0
    )
    filtered = _data(
        await client.get(
            run_files,
            params={
                "caseExecutionId": case_id,
                "states": "AVAILABLE,EXPIRED",
                "kinds": "LOG,HTML",
                "size": 1,
            },
        )
    )
    assert filtered["total"] == 2 and filtered["items"][0]["id"] == earlier_id
    for filters in ({"kinds": "LOG"}, {"states": "EXPIRED"}):
        assert _data(await client.get(run_files, params=filters))["total"] == 0
    for filters in ({"kinds": "HTML,UNKNOWN"}, {"states": "AVAILABLE,"}):
        assert (await client.get(run_files, params=filters)).status_code == 400
    assert (
        await client.get(report_cases, params={"includeCaseTitles": "invalid"})
    ).status_code == 400
    assert (
        _data(await client.get(run_files, params={"caseExecutionId": str(uuid4())}))["total"] == 0
    )
    assert _data(await client.get(path, params={"page": 3, "size": 1})) == {
        "items": [],
        "page": 3,
        "size": 1,
        "total": 2,
        "totalPages": 2,
    }
    response = await client.get(f"{path}/{artifact_id}")
    assert response.status_code == 200 and response.content == raw
    assert response.headers["content-type"] == "application/octet-stream"
    assert "sandbox" in response.headers["content-security-policy"]
    await run_orm_transaction(
        alias,
        lambda: (
            OfflineImportUploadRow.objects.using(alias)
            .filter(workspace_id=workspace_id, business_id=earlier_id)
            .update(has_expired_at=True, expired_at=observed)
        ),
        lock_installation=True,
    )
    expired = _data(await client.get(run_files, params={"states": "EXPIRED", "kinds": "HTML"}))
    assert expired["total"] == 1 and expired["items"][0]["id"] == earlier_id
    assert expired["items"][0]["state"] == "EXPIRED"
    foreign = await workspace(client, "foreign-report")
    assert (await client.get(run_files.replace(workspace_id, foreign))).status_code == 404
    assert (
        await client.get(
            f"/api/v1/workspaces/{foreign}/attempts/{attempt_id}/artifacts/{artifact_id}"
        )
    ).status_code == 404
