"""Use a real lease and dedicated database to verify static-row reads are authorized by the frozen suite entry.

Preserving historical reads with no entry index and standalone cases.
"""

from base64 import b64encode
from dataclasses import dataclass
from hashlib import sha256, sha512
from uuid import uuid4

import httpx
import pytest
from test_auth import login, setup
from test_lease_mysql import auth, claim_body, device, queued_browser_jobs
from test_workspace import workspace

from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.execution.models import CaseExecutionRow, JobRow
from srv.execution.services.candidate_sources_orm import CandidateSources
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_transaction


@dataclass(frozen=True)
class FrozenVariant:
    """The same row key is used across matrix variants; the scenario directly specifies the expected response.

    The first entry's execution axes can be adjusted to check binding separately.
    """

    index: int | None
    version_pick: int
    content: bytes | None
    second_value: str = "B"
    first_role: str = "reader"
    first_browser: str = "chromium"
    case_root: bool = False


def _asset(kind: str, version_id: str, document: dict[str, object]) -> dict[str, object]:
    """Frozen assets compute the document digest from the standard asset envelope; version.

    Resource identifiers are generated separately so two versions with identical content still differ.
    """
    body = {"kind": kind, "document": document}
    return {
        **body,
        "versionId": version_id,
        "resourceId": str(uuid4()),
        "sha256": sha256(canonical_bytes(body)).hexdigest(),
    }


def _source(
    case: CaseExecutionRow, versions: tuple[str, str], variant: FrozenVariant
) -> dict[str, object]:
    """Fix the case's default matrix for the first entry and override the version for the second.

    The complete raw source preserves actual resource order and validation target.
    """
    catalog_id = str(uuid4())
    owner = _asset(
        "CASE",
        case.case_version_id,
        {
            "schemaVersion": "1.0",
            "caseKey": "read",
            "title": "Read",
            "kind": "READ",
            "roleKey": "reader",
            "catalogVersionId": catalog_id,
            "datasetVersionId": versions[0],
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    )
    assets = [
        owner,
        _asset(
            "ELEMENT_CATALOG",
            catalog_id,
            {
                "schemaVersion": "1.0",
                "elements": [{"key": "name", "locator": {"by": "veriqId", "value": "name"}}],
            },
        ),
    ]
    for version_id, value in zip(versions, ("A", variant.second_value), strict=True):
        if variant.case_root and version_id != versions[0]:
            break
        assets.append(
            _asset(
                "DATASET",
                version_id,
                {
                    "schemaVersion": "1.0",
                    "columns": {"name": "string"},
                    "rows": [{"key": "shared", "values": {"name": value}}],
                },
            )
        )
    root = owner
    if not variant.case_root:
        root = _asset(
            "SUITE",
            str(uuid4()),
            {
                "schemaVersion": "1.0",
                "cases": [
                    {
                        "versionId": case.case_version_id,
                        "roleKeys": [variant.first_role],
                        "browsers": [variant.first_browser],
                    },
                    {"versionId": case.case_version_id, "datasetVersionId": versions[1]},
                ],
            },
        )
        assets.append(root)
    source = {
        "schemaVersion": "1.0",
        "workspaceId": case.workspace_id,
        "engineVersion": "0.1.0",
        "entryCaseVersionIds": [case.case_version_id],
        "assets": assets,
        "validationTarget": {
            "resourceId": root["resourceId"],
            "versionId": root["versionId"],
            "revision": 1,
        },
    }
    return {**source, "sourceHash": asset_source_hash(source)}


def _snapshot(
    case: CaseExecutionRow, source: dict[str, object], version_id: str, variant: FrozenVariant
) -> dict[str, object]:
    """Generate the digest from the real row of the requested version; crossed scenarios change only version.

    Entry ownership, preserving the row's own integrity.
    """
    value = ("A", variant.second_value)[variant.version_pick]
    row = {"key": "shared", "values": {"name": value}}
    origin = "https://example.test"
    return {
        "schemaVersion": "2.0",
        "workspaceId": case.workspace_id,
        "runId": case.run_id,
        "caseExecutionId": case.business_id,
        "caseVersionId": case.case_version_id,
        "assetSourceHash": source["sourceHash"],
        "environmentVersionId": str(uuid4()),
        "environment": {
            "schemaVersion": "1.0",
            "baseURL": origin,
            "apiBaseURL": origin,
            "allowedOrigins": [origin],
            "locale": "en-US",
            "timezone": "UTC",
            "roles": [
                {
                    "roleKey": "reader",
                    "authAdapterVersionId": str(uuid4()),
                    "secretRef": "business",
                    "secretVersionId": str(uuid4()),
                }
            ],
        },
        "roleKey": "reader",
        "browser": "chromium",
        "variables": {},
        "secretVersions": [],
        "namespace": "attempt_" + case.business_id.replace("-", ""),
        "attemptNo": 1,
        **({"suiteEntryIndex": variant.index} if variant.index is not None else {}),
        "datasetVersionId": version_id,
        "selectedRow": {
            "versionId": version_id,
            "rowKey": "shared",
            "rowSha256": sha256(canonical_bytes(row)).hexdigest(),
        },
    }


def _store_manifest(
    sources: CandidateSources, job: JobRow, case: CaseExecutionRow, source: dict[str, object]
) -> str:
    """Before claim, store the complete manifest and descriptor referencing the actual frozen bytes.

    Static-read cases complete real activation with this set of server digests.
    """
    entrypoint = f"cases/{case.case_version_id}.test.ts"
    bundle_files = []
    for path, content in [
        ("source/asset-snapshot.json", canonical_bytes(source)),
        (entrypoint, b"export {};\n"),
    ]:
        bundle_files.append(
            {"path": path, "sha256": sources.store(content), "sizeBytes": len(content)}
        )
    bundle = {
        "schemaVersion": "1.0",
        "sourceHash": source["sourceHash"],
        "engineVersion": "0.1.0",
        "compilerVersion": "0.1.0",
        "runnerSdkVersion": "0.1.0",
        "entrypoints": [{"caseVersionId": case.case_version_id, "path": entrypoint}],
        "files": bundle_files,
        "dependencies": [
            {
                "name": "@veriq/runner-sdk",
                "version": "0.1.0",
                "integrity": "sha512-" + b64encode(sha512(b"fixture").digest()).decode("ascii"),
            }
        ],
    }
    assert not validate_schema("CompiledAssetBundle", bundle)
    manifest = {
        "schemaVersion": "1.0",
        "workspaceId": case.workspace_id,
        "jobId": job.business_id,
        "snapshotSha256": job.snapshot_hash,
        "engineVersion": "0.1.0",
        "kind": "TEST",
        "caseExecutionId": case.business_id,
        "caseVersionId": case.case_version_id,
        "executionSnapshotSha256": job.snapshot_hash,
        "compiledBundleSha256": sources.store(canonical_bytes(bundle)),
    }
    assert not validate_schema("TestJobManifestV1", manifest)
    return sources.store(canonical_bytes(manifest))


async def _freeze(db: Database, ws: str, job_id: str, variant: FrozenVariant) -> str:
    """Write the legitimate raw source and snapshot into an existing unclaimed queued job.

    Version mismatch is expressed only by the internal frozen relation the test constructs.
    """
    versions = (str(uuid4()), str(uuid4()))
    version_id = versions[variant.version_pick]
    alias = orm_alias(db.settings)

    def freeze_variant():
        job = JobRow.objects.using(alias).get(business_id=job_id)
        case = CaseExecutionRow.objects.using(alias).get(business_id=job.case_execution_id)
        sources = CandidateSources(alias, job.created_by, ws)
        source = _source(case, versions, variant)
        frozen = _snapshot(case, source, version_id, variant)
        assert not validate_schema("AssetSnapshotV1", source)
        assert not validate_schema("ConnectedExecutionSnapshotV2", frozen)
        case.source_snapshot_hash = sources.store(canonical_bytes(source))
        case.save(using=alias, update_fields=["source_snapshot_hash"])
        job.snapshot_hash = sources.store(canonical_bytes(frozen))
        job.manifest_hash = _store_manifest(sources, job, case, source)
        job.required_capabilities = {
            **job.required_capabilities,
            "connectedDatasets": "2.0",
            "environmentVersionId": frozen["environmentVersionId"],
        }
        job.save(
            using=alias, update_fields=["snapshot_hash", "manifest_hash", "required_capabilities"]
        )

    await run_orm_transaction(alias, freeze_variant, lock_installation=True)
    return version_id


async def _active_attempt(
    client: httpx.AsyncClient, credentials: dict[str, str], job_id: str
) -> tuple[str, dict[str, str]]:
    """Declare connected capability and activate the target job through the real device claim endpoint.

    Static requests use the lease and fence proof issued by that attempt.
    """
    request = claim_body(credentials)
    request["capabilities"] = {**request["capabilities"], "connectedDatasets": "2.0"}
    headers = auth(credentials)
    claimed = await client.post("/api/v1/runtime/jobs/claim", json=request, headers=headers)
    assert claimed.status_code == 200
    claim = claimed.json()["data"]
    assert claim["jobId"] == job_id
    base = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    proof = {key: claim[key] for key in ("leaseToken", "fencingToken")}
    activated = await client.post(f"{base}/activate", json=proof, headers=headers)
    assert activated.status_code == 200
    assert activated.json()["data"]["activated"] is True
    return f"{base}/datasets/static", {
        **headers,
        "X-VeriQ-Lease-Token": proof["leaseToken"],
        "X-VeriQ-Fencing-Token": str(proof["fencingToken"]),
    }


@pytest.mark.parametrize(
    "variant",
    [
        pytest.param(
            FrozenVariant(0, 0, b'{"key":"shared","values":{"name":"A"}}'), id="zero-default"
        ),
        pytest.param(
            FrozenVariant(1, 1, b'{"key":"shared","values":{"name":"B"}}'), id="one-override"
        ),
        pytest.param(FrozenVariant(0, 1, None), id="crossed-version"),
        pytest.param(FrozenVariant(0, 1, None, second_value="A"), id="crossed-identical-content"),
        pytest.param(FrozenVariant(0, 0, None, first_role="editor"), id="wrong-role"),
        pytest.param(FrozenVariant(0, 0, None, first_browser="firefox"), id="wrong-browser"),
        pytest.param(FrozenVariant(2, 0, None), id="missing-entry"),
        pytest.param(
            FrozenVariant(None, 1, b'{"key":"shared","values":{"name":"B"}}'), id="no-index"
        ),
        pytest.param(
            FrozenVariant(3, 0, b'{"key":"shared","values":{"name":"A"}}', case_root=True),
            id="historical-case-index",
        ),
    ],
)
async def test_static_row_belongs_to_frozen_variant(
    site: tuple[httpx.AsyncClient, Database], variant: FrozenVariant
) -> None:
    """In the same active lease, first confirm the body is readable for the compilation closure.

    Then verify the row-specific endpoint can read only the version actually assigned to that variant.
    """
    client, db = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    credentials = await device(client, ws)
    (job_id,) = await queued_browser_jobs(client, db, ws, 1)
    version_id = await _freeze(db, ws, job_id, variant)
    path, headers = await _active_attempt(client, credentials, job_id)
    dataset = await client.post(
        path, json={"selection": "DATASET", "versionId": version_id}, headers=headers
    )
    assert dataset.status_code == 200
    assert dataset.json()["rows"] == [
        {"key": "shared", "values": {"name": ("A", variant.second_value)[variant.version_pick]}}
    ]
    result = await client.post(
        path,
        json={"selection": "ROW", "versionId": version_id, "rowKey": "shared"},
        headers=headers,
    )
    if variant.content is None:
        assert result.status_code == 403
        assert result.json()["code"] == "DATASET_NOT_ASSIGNED"
    else:
        assert result.status_code == 200
        assert result.content == variant.content

        # Resolve the persisted attempt via the same annotated query as database verification.
        from srv.quality.database_evidence import (
            EvidenceAccess,
            Verification,
            _attempts,
            _lookup_value,
        )

        alias = orm_alias(db.settings)

        def lookup() -> str | None:
            job = JobRow.objects.using(alias).get(business_id=job_id)
            attempt = _attempts(alias, ws, job.run_id, job.case_execution_id).get(job_id=job_id)
            scope = Verification(
                alias, db.settings, ws, job.run_id, EvidenceAccess("", lambda: None)
            )
            return _lookup_value(scope, attempt, "name")

        assert (
            await run_orm_transaction(alias, lookup) == dataset.json()["rows"][0]["values"]["name"]
        )


def test_evidence_resolves_frozen_matrix_rows_and_checks_conflicts():
    from srv.core.problem import Problem
    from srv.quality.database_evidence import correlation_value
    from srv.resources.datasets.services.connected_datasets import (
        FrozenDatasetCase,
        frozen_execution_row,
    )

    case = CaseExecutionRow(
        business_id=str(uuid4()),
        workspace_id=str(uuid4()),
        run_id=str(uuid4()),
        case_version_id=str(uuid4()),
    )
    binding = FrozenDatasetCase(
        case.business_id, case.workspace_id, case.run_id, case.case_version_id, "digest"
    )
    versions = (str(uuid4()), str(uuid4()))
    for index, name in enumerate(("A", "B")):
        variant = FrozenVariant(index, index, None)
        source = _source(case, versions, variant)
        snapshot = _snapshot(case, source, versions[index], variant)
        row = frozen_execution_row(source, snapshot, binding)
        assert row == {"key": "shared", "values": {"name": name}}
        hydrated = {**snapshot, "dataRow": row}
        assert correlation_value("name", "run", "attempt", "case", hydrated) == name
        assert (
            correlation_value(
                "name", "run", "attempt", "case", {**hydrated, "variables": {"name": "other"}}
            )
            is None
        )
        snapshot["selectedRow"]["rowSha256"] = "0" * 64
        with pytest.raises(Problem, match="Frozen row differs"):
            frozen_execution_row(source, snapshot, binding)
