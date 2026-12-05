import hashlib
import json
from pathlib import Path
from uuid import uuid4

import pytest
from test_auth import setup, login
from test_workspace import workspace
from test_publish import create, publish, published as published
from execution_fixture import environment as environment
from historical_validation import seed_historical_validation_attempt
from test_lease_mysql import device
from compiler_fixture import compiler_settings
from srv.execution.services.server_compilation import _claim as claim_validation
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.devices.models import RuntimeRow
from srv.execution.services import candidate_sources_orm
from srv.persistence.django_orm import orm_alias, run_orm_connection, run_orm_transaction
from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
from srv.reports.models import ArtifactRow
from srv.resources.models import ResourceVersionRow, ValidationReceiptRow


def _resource_lock(*parts: str) -> str:
    """Generate compact UTF-8 content and a digest for a fixed string array with the standard library.

    Independently verifying the job-persisted resource lock identifier.
    """
    raw = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _snapshot(alias, ws, job):
    """Read the original snapshot using the requested workspace and job content digest.

    Verifying separately the workspace of the job and of the frozen data.
    """
    assert job.workspace_id == ws
    frozen = json.loads(
        ArtifactRow.objects.using(alias).get(workspace_id=ws, sha256=job.snapshot_hash).content
    )
    assert frozen["workspaceId"] == ws
    return frozen


def _assert_dataset_snapshots(alias, ws, env, datasets, reference, run_id):
    """Determine the expected dataset and row value from the submitted suite's entry order.

    Verifying execution provenance, frozen snapshot, and data resource lock item by item.
    """
    from srv.core.contracts import canonical_bytes, validate_schema

    jobs = list(JobRow.objects.using(alias).filter(run_id=run_id))
    assert len(jobs) == 2
    executions = list(CaseExecutionRow.objects.using(alias).filter(run_id=run_id))
    assert {e.provenance["datasetVersionId"] for e in executions} == set(datasets)
    assert {e.provenance["suiteEntryIndex"] for e in executions} == {0, 1}
    environment_version = ResourceVersionRow.objects.using(alias).get(business_id=env)
    versions = [
        ResourceVersionRow.objects.using(alias).get(business_id=dataset_id)
        for dataset_id in datasets
    ]
    assert versions[0].resource_id != versions[1].resource_id
    by_id = {execution.business_id: execution for execution in executions}
    assert {job.case_execution_id for job in jobs} == set(by_id)
    for job in jobs:
        execution = by_id[job.case_execution_id]
        index = execution.provenance["suiteEntryIndex"]
        dataset_id = datasets[index]
        assert execution.provenance["datasetVersionId"] == dataset_id
        frozen = _snapshot(alias, ws, job)
        assert execution.provenance["rowKey"] == "same"
        assert frozen["caseExecutionId"] == execution.business_id
        assert frozen["datasetVersionId"] == dataset_id
        assert not validate_schema("ConnectedExecutionSnapshotV2", frozen)
        assert "dataRow" not in frozen
        assert frozen["datasetBindings"] == {"reference": reference}
        row = {"key": "same", "values": {"value": ("A", "B")[index]}}
        assert frozen["selectedRow"] == {
            "versionId": dataset_id,
            "rowKey": "same",
            "rowSha256": hashlib.sha256(canonical_bytes(row)).hexdigest(),
        }
        assert frozen["variables"] == {"initial": "frozen input"} and frozen["authAdapters"]
        assert "synthetic-business-secret" not in json.dumps(frozen)
        assert job.required_capabilities["resourceKeys"] == [
            _resource_lock("identity", environment_version.resource_id, "business", "reader"),
            _resource_lock("data", versions[index].resource_id, "same"),
        ]

    dependency_ids = {job.required_capabilities["validationJobId"] for job in jobs}
    assert len(dependency_ids) == 1
    migration = JobRow.objects.using(alias).get(business_id=dependency_ids.pop())
    assert {execution.source_snapshot_hash for execution in executions} == {migration.snapshot_hash}
    assert migration.kind == "VALIDATE"
    assert migration.required_capabilities["connectedDatasets"] == "2.0"
    return migration


def _assert_data_free_snapshot(alias, ws, run_id, env):
    """Read the execution and snapshot from a debug run's persisted records.

    Confirming an empty data row keeps only an empty source key and adds no data resource lock.
    """
    execution = CaseExecutionRow.objects.using(alias).get(run_id=run_id)
    job = JobRow.objects.using(alias).get(run_id=run_id)
    environment_version = ResourceVersionRow.objects.using(alias).get(business_id=env)
    frozen = _snapshot(alias, ws, job)
    assert execution.provenance["rowKey"] is None
    assert execution.provenance["datasetVersionId"] is None
    assert frozen["caseExecutionId"] == execution.business_id
    assert "dataRow" not in frozen and "datasetVersionId" not in frozen
    assert job.required_capabilities["resourceKeys"] == [
        _resource_lock("identity", environment_version.resource_id, "business", "reader"),
    ]


async def test_suite_matrix_preserves_dataset_row_provenance_and_frozen_variables(site):
    """Verify the cross-dataset matrix, frozen inputs, and resource locks through the real run endpoint.

    Retaining idempotency and capacity-control assertions for the same run.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    env = await environment(c, db, ws)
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
    reference = await published(
        c,
        db,
        ws,
        "reference",
        "DATASET",
        {
            "schemaVersion": "2.0",
            "shape": "TABLE",
            "fields": {},
            "source": {"kind": "STATIC", "rows": []},
        },
    )
    case = await published(
        c,
        db,
        ws,
        "case",
        "CASE",
        {
            "schemaVersion": "1.0",
            "caseKey": "case",
            "title": "Frozen",
            "kind": "READ",
            "roleKey": "reader",
            "catalogVersionId": catalog,
            "initialVariables": {"initial": "string"},
            "datasetBindings": {"reference": reference},
            "steps": [
                {"id": "fill", "action": "fill", "target": "name", "value": "{{vars.initial}}"}
            ],
        },
    )
    # Variants share a row key but freeze the old table and new tree respectively; identity must retain
    # the dataset version, and the execution row contains only stable keys and field values.
    datasets = [
        await published(
            c,
            db,
            ws,
            "datasetA",
            "DATASET",
            {
                "schemaVersion": "1.0",
                "columns": {"value": "string"},
                "rows": [{"key": "same", "values": {"value": "A"}}],
            },
        ),
        await published(
            c,
            db,
            ws,
            "datasetB",
            "DATASET",
            {
                "schemaVersion": "2.0",
                "shape": "TREE",
                "fields": {"value": {"type": "string", "required": True, "nullable": False}},
                "source": {
                    "kind": "STATIC",
                    "rows": [
                        {"key": "same", "values": {"value": "B"}, "parentKey": None, "order": 0}
                    ],
                },
            },
        ),
    ]
    suite = await published(
        c,
        db,
        ws,
        "suite",
        "SUITE",
        {
            "schemaVersion": "1.0",
            "cases": [
                {"versionId": case, "datasetVersionId": datasets[0]},
                {
                    "versionId": case,
                    "datasetVersionId": datasets[1],
                    "roleKeys": ["reader", "absent"],
                },
            ],
        },
    )
    data = {
        "suiteVersionId": suite,
        "environmentVersionId": env,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [d["runnerId"]],
    }
    endpoint = f"/api/v1/workspaces/{ws}/runs"
    bad = await c.post(endpoint, json=data, headers={"Idempotency-Key": str(uuid4())})
    assert bad.status_code == 422, bad.text
    data["variables"] = {"initial": "frozen input"}
    key = str(uuid4())
    # The second suite entry selects a missing role after the normal role has been queued; the whole batch
    # write must roll back, and the same request key can still be used for the corrected role selection.
    late_failure = await c.post(
        endpoint, json={**data, "roleKeys": ["reader", "absent"]}, headers={"Idempotency-Key": key}
    )
    assert late_failure.status_code == 422, late_failure.text
    assert late_failure.json()["code"] == "ROLE_UNAVAILABLE"
    alias = orm_alias(db.settings)
    assert not await CaseExecutionRow.objects.using(alias).filter(workspace_id=ws).aexists()
    assert not await JobRow.objects.using(alias).filter(workspace_id=ws, kind="TEST").aexists()
    plan_path = f"/api/v1/workspaces/{ws}/execution-plans"
    registration = await RuntimeRow.objects.using(alias).aget(business_id=d["runnerId"])
    registered_caps = registration.capabilities
    registered = RuntimeRow.objects.using(alias).filter(business_id=d["runnerId"])
    await registered.aupdate(capabilities={**registered_caps, "connectedDatasets": "2.0"})
    saved_plan = await c.post(
        plan_path,
        json={**data, "name": "Frozen matrix", "overlapPolicy": "QUEUE", "maxCaseRetries": 0},
    )
    assert saved_plan.status_code == 201, saved_plan.text
    plan = saved_plan.json()["data"]
    preview = f"{plan_path}/{plan['id']}/matrix-preview"
    jobs_before = await JobRow.objects.using(alias).filter(workspace_id=ws).acount()
    for index, dataset_id in enumerate(datasets):
        response_page = await c.get(
            preview, params={"revision": plan["revision"], "page": index + 1, "size": 1}
        )
        assert response_page.status_code == 200, response_page.text
        matrix = response_page.json()["data"]
        assert matrix["total"] == matrix["totalPages"] == 2
        assert matrix["items"] == [
            {
                "suiteEntryIndex": index,
                "caseVersionId": case,
                "datasetVersionId": dataset_id,
                "rowKey": "same",
                "roleKey": "reader",
                "browser": "chromium",
                "compatibleRuntimeIds": [d["runnerId"]],
            }
        ]
    assert await JobRow.objects.using(alias).filter(workspace_id=ws).acount() == jobs_before
    await registered.aupdate(capabilities=registered_caps)
    incompatible = await c.get(preview, params={"revision": plan["revision"]})
    assert incompatible.status_code == 200, incompatible.text
    assert [v["compatibleRuntimeIds"] for v in incompatible.json()["data"]["items"]] == [[], []]
    response = await c.post(endpoint, json=data, headers={"Idempotency-Key": key})
    assert response.status_code == 202, response.text
    run = response.json()["data"]
    assert (await c.post(endpoint, json=data, headers={"Idempotency-Key": key})).json()[
        "data"
    ] == run
    alias = orm_alias(db.settings)

    def inspect_dataset_snapshots():
        return _assert_dataset_snapshots(alias, ws, env, datasets, reference, run["id"])

    migration = await run_orm_connection(alias, inspect_dataset_snapshots)

    async def current_migration():
        retry = await c.post(endpoint, json=data, headers={"Idempotency-Key": str(uuid4())})
        assert retry.status_code == 202, retry.text
        jobs = JobRow.objects.using(alias).filter(run_id=retry.json()["data"]["id"])
        ids = {job.required_capabilities["validationJobId"] async for job in jobs}
        assert len(ids) == 1
        cancelled = await c.post(
            endpoint + "/" + retry.json()["data"]["id"] + "/cancel",
            json={"reason": "Release isolated test capacity"},
        )
        assert cancelled.json()["data"]["outcome"] == "CANCELLED"
        return ids.pop()

    previous = migration.business_id
    assert await current_migration() == previous
    for outcome in ("ERROR", "CANCELLED"):
        assert (
            await JobRow.objects.using(alias)
            .filter(business_id=previous)
            .aupdate(state="FINISHED", outcome_value=outcome, has_outcome=True)
            == 1
        )
        replacement = await current_migration()
        assert replacement != previous
        assert await current_migration() == replacement
        assert (await JobRow.objects.using(alias).aget(business_id=previous)).outcome == outcome
        previous = replacement
    empty = {k: v for k, v in data.items() if k != "suiteVersionId"}
    empty["caseVersionIds"] = []
    zero = await c.post(endpoint, json=empty, headers={"Idempotency-Key": str(uuid4())})
    assert zero.status_code == 202, zero.text
    assert zero.json()["data"]["outcome"] == "INCOMPLETE"
    assert zero.json()["data"]["reasonCode"] == "NO_CASES_SELECTED"
    for _ in range(9):
        admitted = await c.post(endpoint, json=data, headers={"Idempotency-Key": str(uuid4())})
        assert admitted.status_code == 202, admitted.text
    overflow = await c.post(endpoint, json=data, headers={"Idempotency-Key": str(uuid4())})
    assert overflow.status_code == 429 and overflow.json()["code"] == "RUN_LIMIT"
    assert (await c.post(endpoint, json=data, headers={"Idempotency-Key": key})).status_code == 202
    cancelled = await c.post(
        endpoint + f"/{run['id']}/cancel", json={"reason": "Operator cancellation"}
    )
    assert cancelled.status_code == 200, cancelled.text
    assert (
        cancelled.json()["data"]["state"] == "FINISHED"
        and cancelled.json()["data"]["outcome"] == "CANCELLED"
    )
    assert (
        await c.post(endpoint, json=data, headers={"Idempotency-Key": str(uuid4())})
    ).status_code == 202


async def test_debug_candidate_waits_for_validation_without_fabricating_published_version(site):
    """A debug run first freezes a candidate snapshot without data rows.

    It can be claimed only after the original validation job completes, and it generates no published version.
    """
    from test_publish import create, queue, completed
    from test_lease_mysql import auth, claim_body

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    env = await environment(c, db, ws)
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
        },
    )
    path = await create(
        c,
        ws,
        "draft",
        {
            "kind": "CASE",
            "document": {
                "schemaVersion": "1.0",
                "caseKey": "draft",
                "title": "Draft",
                "kind": "READ",
                "roleKey": "reader",
                "catalogVersionId": catalog,
                "steps": [{"id": "open", "action": "goto", "path": "/"}],
            },
        },
    )
    preview, validation = await queue(c, path)
    data = {
        "draftValidationJobId": validation["id"],
        "environmentVersionId": env,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [d["runnerId"]],
    }
    admitted = await c.post(
        f"/api/v1/workspaces/{ws}/runs", json=data, headers={"Idempotency-Key": str(uuid4())}
    )
    assert admitted.status_code == 202, admitted.text
    assert admitted.json()["data"]["triggerKind"] == "DEBUG"
    alias = orm_alias(db.settings)

    def verify_draft_candidate():
        assert (
            not ResourceVersionRow.objects.using(alias)
            .filter(business_id=preview["candidateVersionId"])
            .exists()
        )
        _assert_data_free_snapshot(alias, ws, admitted.json()["data"]["id"], env)

    await run_orm_connection(alias, verify_draft_candidate)
    assert (
        await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    ).status_code == 204
    # When the dependency is incomplete, claim returns an empty response; the validation fixture then
    # supplies the receipt, verifying the same claim request replay retrieves the same execution attempt.
    await completed(db, validation["id"])
    request = claim_body(d)
    claim = await c.post("/api/v1/runtime/jobs/claim", json=request, headers=auth(d))
    assert claim.status_code == 200, claim.text
    recovered = await c.post("/api/v1/runtime/jobs/claim", json=request, headers=auth(d))
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()["data"]["attemptId"] == claim.json()["data"]["attemptId"]


async def test_draft_run_selects_frozen_rows(site, monkeypatch):
    """Verify the frozen candidate expands specified rows in the matrix's original order.

    Omitting the selection keeps the full matrix, and resubmitting the same idempotent request reuses the original run.
    """
    from test_publish import queue

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    runtime = await device(c, ws)
    env = await environment(c, db, ws)
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
        },
    )
    dataset = await published(
        c,
        db,
        ws,
        "dataset",
        "DATASET",
        {
            "schemaVersion": "1.0",
            "columns": {"value": "string"},
            "rows": [{"key": key, "values": {"value": f"frozen-{key}"}} for key in "abc"],
        },
    )
    draft = await create(
        c,
        ws,
        "draft",
        {
            "kind": "CASE",
            "document": {
                "schemaVersion": "1.0",
                "caseKey": "draft",
                "title": "Draft",
                "kind": "READ",
                "roleKey": "reader",
                "catalogVersionId": catalog,
                "datasetVersionId": dataset,
                "steps": [{"id": "open", "action": "goto", "path": "/"}],
            },
        },
    )
    _, validation = await queue(c, draft)
    path = f"/api/v1/workspaces/{ws}/runs"
    request = {
        "draftValidationJobId": validation["id"],
        "environmentVersionId": env,
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [runtime["runnerId"]],
    }

    async def create_run(data, key=None):
        return await c.post(path, json=data, headers={"Idempotency-Key": key or str(uuid4())})

    key = str(uuid4())
    selected = await create_run({**request, "dataRowKeys": ["b"]}, key)
    assert selected.status_code == 202, selected.text
    run_id = selected.json()["data"]["id"]
    replay = await create_run({**request, "dataRowKeys": ["b"]}, key)
    assert replay.json()["data"]["id"] == run_id
    changed = await create_run({**request, "dataRowKeys": ["a"]}, key)
    assert changed.status_code == 409
    assert changed.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert "frozen-b" not in selected.text

    for keys in ([], ["b", "b"], [f"row{i}" for i in range(1001)]):
        rejected = await create_run({**request, "dataRowKeys": keys})
        assert rejected.status_code == 400
    missing = await create_run({**request, "dataRowKeys": ["missing"]})
    assert missing.status_code == 422
    assert missing.json()["code"] == "INVALID_DATA_ROW_SELECTION"
    published_selection = {k: value for k, value in request.items() if k != "draftValidationJobId"}
    rejected = await create_run({**published_selection, "caseVersionIds": [], "dataRowKeys": ["b"]})
    assert rejected.status_code == 422
    assert rejected.json()["code"] == "INVALID_DATA_ROW_SELECTION"

    async def measured_create_run(data):
        """Count published-version queries on a real database connection.

        Increasing data rows for the same candidate case should not increase this query count.
        """
        from django.db.backends.utils import CursorWrapper

        version_reads = 0
        execute = CursorWrapper.execute

        def count_versions(cursor, statement, params=None):
            nonlocal version_reads
            sql = statement.lstrip().lower()
            if sql.startswith("select") and "veriq_resource_versions" in sql:
                version_reads += 1
            return execute(cursor, statement, params)

        with monkeypatch.context() as capture:
            capture.setattr(CursorWrapper, "execute", count_versions)
            response = await create_run(data)
        return response, version_reads

    subset, subset_reads = await measured_create_run({**request, "dataRowKeys": ["c", "a"]})
    assert subset.status_code == 202, subset.text
    full, full_reads = await measured_create_run(request)
    assert full.status_code == 202, full.text
    assert 0 < full_reads == subset_reads
    alias = orm_alias(db.settings)

    def verify_selected_rows():
        runs = RunRow.objects.using(alias)
        assert runs.filter(workspace_id=ws).count() == 3
        for response, expected in (
            (selected, ["b"]),
            (subset, ["a", "c"]),
            (full, ["a", "b", "c"]),
        ):
            admitted = runs.get(business_id=response.json()["data"]["id"])
            artifact = ArtifactRow.objects.using(alias).get(
                workspace_id=ws, sha256=admitted.snapshot_hash
            )
            matrix = json.loads(artifact.content)["matrix"]
            assert [entry["provenance"]["rowKey"] for entry in matrix] == expected
            jobs = list(JobRow.objects.using(alias).filter(run_id=admitted.business_id))
            assert len(jobs) == len(expected)
            for job in jobs:
                frozen = _snapshot(alias, ws, job)
                row_key = frozen["selectedRow"]["rowKey"]
                assert row_key in expected
                assert frozen["selectedRow"]["versionId"] == dataset
                assert "dataRow" not in frozen

    await run_orm_connection(alias, verify_selected_rows)


async def test_claim_skips_corrupt_historical_inputs_and_aggregates_failed_run(site, monkeypatch):
    from test_lease_mysql import auth, claim_body, queued_browser_jobs
    from srv.core.contracts import canonical_bytes
    from srv.core.problem import Problem

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    runtime = await device(c, ws)
    _, receipt_id, source = await historical_dataset_case(c, db, ws)
    broken_ids = [(await queued_browser_jobs(c, db, ws, 1))[0] for _ in range(4)]
    (ready,) = await queued_browser_jobs(c, db, ws, 1)
    runs, cases, frozen_hashes = [], [], []
    alias = orm_alias(db.settings)

    def corrupt_frozen_inputs():
        receipt = ValidationReceiptRow.objects.using(alias).get(business_id=receipt_id)
        for index, job_id in enumerate(broken_ids):
            job = JobRow.objects.using(alias).get(business_id=job_id)
            case = CaseExecutionRow.objects.using(alias).get(business_id=job.case_execution_id)
            runs.append(job.run_id)
            cases.append(case.business_id)
            if index == 0:
                ArtifactRow.objects.using(alias).filter(
                    workspace_id=ws, sha256=case.source_snapshot_hash
                ).update(content=b"synthetic-corruption")
            elif index == 1:
                job.snapshot_hash = store_native_artifact(
                    alias,
                    ws,
                    canonical_bytes({"assetSourceHash": source["sourceHash"]}),
                    job.created_by,
                )
                job.required_capabilities = {
                    **job.required_capabilities,
                    "connectedDatasets": "2.0",
                    "validationJobId": receipt.job_id,
                }
                bundle = json.loads(
                    read_native_artifact(alias, ws, receipt.compiled_bundle_sha256).content
                )
                bundle["files"] = [
                    file for file in bundle["files"] if file["path"] != "source/asset-snapshot.json"
                ]
                receipt.compiled_bundle_sha256 = store_native_artifact(
                    alias, ws, canonical_bytes(bundle), job.created_by
                )
                receipt.save(using=alias, update_fields=["compiled_bundle_sha256"])
                job.save(using=alias, update_fields=["snapshot_hash", "required_capabilities"])
            else:
                manifest = historical_test_manifest(alias, job, case, source, pinned=index == 3)
                manifest["compiledBundleSha256"] = receipt.compiled_bundle_sha256
                job.manifest_hash = store_native_artifact(
                    alias, ws, canonical_bytes(manifest), job.created_by
                )
                job.save(using=alias, update_fields=["manifest_hash", "snapshot_hash"])
                case.provenance = {
                    "validationJobId": receipt.job_id if index == 2 else str(uuid4())
                }
                case.save(using=alias, update_fields=["provenance"])
            frozen_hashes.append(job.snapshot_hash)

    await run_orm_transaction(alias, corrupt_frozen_inputs, lock_installation=True)
    request = claim_body(runtime)
    request["capabilities"] = {**request["capabilities"], "connectedDatasets": "2.0"}

    def unavailable(*_):
        raise Problem(503, "ARTIFACT_STORE_UNAVAILABLE", "Storage temporarily unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(candidate_sources_orm, "read_native_artifact", unavailable)
        temporary = await c.post("/api/v1/runtime/jobs/claim", headers=auth(runtime), json=request)
        assert temporary.status_code == 503
    jobs = JobRow.objects.using(alias)
    assert (await jobs.aget(business_id=broken_ids[0])).state == "QUEUED"
    assert (await jobs.aget(business_id=ready)).state == "QUEUED"
    response = await c.post("/api/v1/runtime/jobs/claim", headers=auth(runtime), json=request)
    assert response.status_code == 200, response.text
    assert response.json()["data"]["jobId"] == ready
    alias = orm_alias(db.settings)

    def verify_rejected_inputs():
        for job_id, case_id, run_id, original_hash in zip(broken_ids, cases, runs, frozen_hashes):
            job = JobRow.objects.using(alias).get(business_id=job_id)
            case = CaseExecutionRow.objects.using(alias).get(business_id=case_id)
            run = RunRow.objects.using(alias).get(business_id=run_id)
            assert job.snapshot_hash == original_hash
            for record in (job, case, run):
                assert (record.state, record.outcome) == ("FINISHED", "ERROR")
            assert run.reason_code == "COMPILED_PROVENANCE_REQUIRED"

    await run_orm_connection(alias, verify_rejected_inputs)


async def historical_dataset_case(c, db, ws):
    """Generate a real case version containing static rows through the normal publish flow.

    Historically assigned suite members and the original validation receipt can each be verified independently.
    """
    dataset = await published(
        c,
        db,
        ws,
        "rows",
        "DATASET",
        {
            "schemaVersion": "1.0",
            "columns": {"name": "string"},
            "rows": [{"key": "k", "values": {"name": "synthetic"}}],
        },
    )
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "e", "locator": {"by": "veriqId", "value": "e"}}],
        },
    )
    path = await create(
        c,
        ws,
        "frozen",
        {
            "kind": "CASE",
            "document": {
                "schemaVersion": "1.0",
                "caseKey": "frozen",
                "kind": "READ",
                "title": "Frozen",
                "roleKey": "reader",
                "catalogVersionId": catalog,
                "datasetVersionId": dataset,
                "steps": [{"id": "s", "action": "goto", "path": "/"}],
            },
        },
    )
    return await publish(c, db, path)


def historical_test_manifest(alias, job, case, source, *, pinned=True):
    """Restore execution assignment using the legacy serialization sample retained by the repository.

    Tests can separately supply a compiled digest, an in-flight validation dependency, or a deliberately corrupted
    manifest.
    """
    from srv.core.contracts import canonical_bytes

    examples = json.loads(Path("packages/contracts/fixtures/compatibility.json").read_bytes())
    frozen = next(x["value"] for x in examples if x["name"] == "execution-snapshot")
    case.case_version_id = case.published_case_version_id = source["entryCaseVersionIds"][0]
    case.has_published_case_version_id = True
    case.candidate_version_id = ""
    case.has_candidate_version_id = False
    asset = next(a for a in source["assets"] if a["kind"] == "DATASET")
    frozen.update(
        dataRow=asset["document"]["rows"][0],
        assetSourceHash=source["sourceHash"],
        workspaceId=job.workspace_id,
        runId=job.run_id,
        caseExecutionId=case.business_id,
        caseVersionId=case.case_version_id,
    )
    if pinned:
        frozen["datasetVersionId"] = asset["versionId"]
    case.source_snapshot_hash = store_native_artifact(
        alias, job.workspace_id, canonical_bytes(source), job.created_by
    )
    case.save(
        using=alias,
        update_fields=[
            "case_version_id",
            "published_case_version_id",
            "has_published_case_version_id",
            "candidate_version_id",
            "has_candidate_version_id",
            "source_snapshot_hash",
        ],
    )
    job.snapshot_hash = store_native_artifact(
        alias, job.workspace_id, canonical_bytes(frozen), job.created_by
    )
    return {
        "schemaVersion": "1.0",
        "workspaceId": job.workspace_id,
        "jobId": job.business_id,
        "kind": "TEST",
        "engineVersion": source["engineVersion"],
        "caseExecutionId": case.business_id,
        "caseVersionId": case.case_version_id,
        "snapshotSha256": job.snapshot_hash,
        "executionSnapshotSha256": job.snapshot_hash,
    }


def historical_compiler_settings(tmp_path, *, connected=False):
    """Construct an approved release per the historical node declaration, using the same version.

    Real claimer to verify cross-node handoff after new data capability is discovered.
    """
    settings = compiler_settings(tmp_path)
    if connected:
        inventory_path = Path(settings.approved_engine_inventory_path)
        inventory = json.loads(inventory_path.read_bytes())
        inventory["engines"][0].update(
            compilerConnectedDatasets="2.0", runnerSdkConnectedDatasets="2.0"
        )
        inventory_path.write_text(json.dumps(inventory), encoding="utf-8")
    return settings


@pytest.mark.parametrize("defect", ["empty", "overflow", "snapshot", "pending", "bundle"])
async def test_historical_manifests_are_verified_before_projection(site, defect, tmp_path):
    """Verify corruption of a historical manifest terminates only the corresponding queued job.

    A compatible node can claim the complete projection, and manifests and attempts already leased to an old device keep
    original values.
    """
    from test_lease_mysql import auth, claim_body, queued_browser_jobs
    from test_publish import queue
    from srv.core.contracts import canonical_bytes

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    runtime = await device(c, ws)
    _, original_receipt, source = await historical_dataset_case(c, db, ws)
    content = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"name": "string"},
            "rows": [{"key": "k", "values": {"name": "synthetic"}}],
        },
    }
    validations = []
    for name in ("wrong-revision", "valid-validation", "old-device-validation"):
        _, assignment = await queue(c, await create(c, ws, name, content))
        validations.append(assignment["id"])
    wrong_validation, valid_validation, device_validation = validations
    bad, pending, compiled, healthy = [
        (await queued_browser_jobs(c, db, ws, 1))[0] for _ in range(4)
    ]
    alias = orm_alias(db.settings)

    def arrange_stored_manifests():
        receipt = ValidationReceiptRow.objects.using(alias).get(business_id=original_receipt)
        dependency = receipt.job_id
        frozen_validations = {}
        for validation_id in validations:
            validation = JobRow.objects.using(alias).get(business_id=validation_id)
            original = json.loads(read_native_artifact(alias, ws, validation.manifest_hash).content)
            original["snapshotSha256"] = validation.snapshot_hash
            if validation_id in (wrong_validation, device_validation):
                original["revision"] += 1
            validation.manifest_hash = store_native_artifact(
                alias, ws, canonical_bytes(original), validation.created_by
            )
            validation.required_capabilities = {
                "compileAssets": True,
                "engineVersion": source["engineVersion"],
            }
            validation.save(using=alias, update_fields=["manifest_hash", "required_capabilities"])
            frozen_validations[validation_id] = (validation.snapshot_hash, validation.manifest_hash)
        original_manifests = {}
        for job_id in (bad, pending, compiled):
            job = JobRow.objects.using(alias).get(business_id=job_id)
            case = CaseExecutionRow.objects.using(alias).get(business_id=job.case_execution_id)
            manifest = historical_test_manifest(alias, job, case, source)
            case.provenance = {"validationJobId": dependency}
            case.save(using=alias, update_fields=["provenance"])
            if job_id == pending or (job_id == bad and defect == "pending"):
                manifest["pendingValidationJobId"] = dependency
                job.required_capabilities = {
                    **job.required_capabilities,
                    "validationJobId": dependency,
                }
            else:
                manifest["compiledBundleSha256"] = receipt.compiled_bundle_sha256
                if job_id == bad and defect == "bundle":
                    manifest["compiledBundleSha256"] = "a" * 64
            if job_id == bad and defect == "snapshot":
                manifest["executionSnapshotSha256"] = "f" * 64
            if job_id == bad and defect == "pending":
                manifest["pendingValidationJobId"] = str(uuid4())
            raw = canonical_bytes(manifest)
            if job_id == bad and defect == "empty":
                raw = b"{}"
            if job_id == bad and defect == "overflow":
                raw = raw[:-1] + b',"number":1e999}'
            job.manifest_hash = store_native_artifact(alias, ws, raw, job.created_by)
            job.save(
                using=alias,
                update_fields=["snapshot_hash", "manifest_hash", "required_capabilities"],
            )
            original_manifests[job_id] = (job.manifest_hash, job.snapshot_hash)
        return dependency, frozen_validations, original_manifests

    dependency, frozen_validations, original_manifests = await run_orm_transaction(
        alias, arrange_stored_manifests, lock_installation=True
    )
    response = await c.post(
        "/api/v1/runtime/jobs/claim", headers=auth(runtime), json=claim_body(runtime)
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["jobId"] == healthy
    legacy_worker = historical_compiler_settings(tmp_path)
    legacy_device = await device(c, ws)
    device_claim = await seed_historical_validation_attempt(
        db, device_validation, legacy_device["runnerId"], str(c.base_url)
    )
    for _ in (wrong_validation, valid_validation):
        assert await claim_validation(db, legacy_worker) is None
    alias = orm_alias(db.settings)

    def inspect_projected_manifests():
        jobs = JobRow.objects.using(alias)
        job = jobs.get(business_id=bad)
        assert (job.state, job.outcome) == ("FINISHED", "ERROR")
        assert (job.manifest_hash, job.snapshot_hash) == original_manifests[bad]
        rejected = jobs.get(business_id=wrong_validation)
        assert (rejected.snapshot_hash, rejected.manifest_hash) == frozen_validations[
            wrong_validation
        ]
        leased = jobs.get(business_id=device_validation)
        attempt = AttemptRow.objects.using(alias).get(business_id=device_claim["attemptId"])
        assert (
            leased.active_attempt_id == attempt.business_id and leased.server_compilation_id is None
        )
        assert (leased.state, attempt.phase) == ("LEASED", "LEASED")
        assert (attempt.snapshot_hash, attempt.manifest_hash) == frozen_validations[
            device_validation
        ]
        assert (leased.snapshot_hash, leased.manifest_hash) == frozen_validations[device_validation]
        assert "connectedDatasets" not in leased.required_capabilities
        assert (rejected.state, rejected.outcome) == ("FINISHED", "ERROR")
        for job_id in (pending, compiled, valid_validation):
            job = jobs.get(business_id=job_id)
            assert job.state == "QUEUED" and job.required_capabilities["connectedDatasets"] == "2.0"
            manifest = json.loads(read_native_artifact(alias, ws, job.manifest_hash).content)
            projected = json.loads(
                read_native_artifact(alias, ws, manifest["snapshotSha256"]).content
            )
            assert projected["schemaVersion"] == "2.0"
            if job_id != valid_validation:
                assert manifest["pendingValidationJobId"] == dependency
                assert manifest["executionSnapshotSha256"] == job.snapshot_hash
                assert "dataRow" not in projected

    await run_orm_connection(alias, inspect_projected_manifests)
    capable_worker = historical_compiler_settings(tmp_path, connected=True)
    claim = await claim_validation(db, capable_worker)
    assert claim is not None and claim.job_id == valid_validation and claim.connected
