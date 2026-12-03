"""Verify new assignment and receipt issuance through real HTTP and isolated MySQL; synthetic release inventory.

Compiled files only test the server's acceptance policy.

Use a temporary inventory file and a frozen source sidecar. Tests start no compiler, engine, or browser and send no
request to an HTTP data source.
"""

from collections.abc import Callable
from dataclasses import dataclass
from functools import partialmethod
from hashlib import sha256
import json
from pathlib import Path
from typing import Literal

import httpx
import pytest
from test_auth import login, setup
from historical_validation import seed_historical_validation_attempt
from test_completion_mysql import upload
from test_http_datasets import REF, config, connection
from test_lease_mysql import auth, claim_body, device
from test_publish import create, queue
from test_workspace import workspace

from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.resources.datasets.connection import DatasetConnection
from srv.execution.models import AttemptRow, CapacityPoolRow, JobRow, ResourceLeaseRow
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias
from srv.reports.models import ArtifactRow
from srv.resources.models import ValidationReceiptRow
from srv.execution.services.server_compilation import _claim
from srv.config.settings import Settings

_CONNECTED = (("compilerConnectedDatasets", "2.0"), ("runnerSdkConnectedDatasets", "2.0"))
_HTTP = (("compilerHttpDatasets", "1.0"), ("runnerSdkHttpDatasets", "1.0"))
_ENGINE_VERSION = "0.1.0"
_RELEASE_FILES = (
    ("package.json", b'{"name":"veriq-r09-test-fixture"}\n'),
    ("package-lock.json", b'{"lockfileVersion":3}\n'),
    ("dependencies.json", b'{"fixture":true}\n'),
    ("engine/compiler.tgz", b"R09 synthetic compiler archive fixture\n"),
)
_CLAIM_PATH = "/api/v1/runtime/jobs/claim"
_DataKind = Literal["none", "static", "http"]
_Site = tuple[httpx.AsyncClient, Database]
_Claim = dict[str, str | int]


@dataclass(frozen=True)
class _Validation:
    """Record the device, job, and digests of a real draft validation.

    Plus the exact source sidecar the queue generated for this validation, for claim and completion to cross-check.
    """

    workspace_id: str
    job_id: str
    source_hash: str
    manifest_hash: str
    source_file: bytes
    credential: dict[str, str]


def _settings_with_inventory(
    settings: Settings,
    path: Path,
    original_init: Callable[..., None],
    /,
    **values: object,
) -> None:
    """Pass this case's temporary inventory path into the existing real site's settings model.

    Inventory reading and structure validation still run in the formal approval service.
    """
    original_init(settings, **{**values, "approved_engine_inventory_path": str(path)})


@pytest.fixture(autouse=True, name="inventory_path")
def _inventory_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Wire in an independent inventory file before the site creates configuration, so claim.

    Completion read from the same temporary path while the shared integration inventory stays in place.
    """
    path = tmp_path / "approved-engine-inventory.json"
    for name, content in _RELEASE_FILES:
        member = tmp_path / name
        member.parent.mkdir(parents=True, exist_ok=True)
        member.write_bytes(content)
    monkeypatch.setattr(
        Settings, "__init__", partialmethod(_settings_with_inventory, path, Settings.__init__)
    )
    return path


@pytest.fixture(name="dataset_deployment")
def _dataset_deployment() -> dict[str, DatasetConnection]:
    """Provide an independent connection registry read by the real site fixture.

    After the workspace and employee exist, register a synthetic definition allowing only unauthenticated reads.
    """
    return {}


async def _queue_validation(
    site: _Site, dataset_deployment: dict[str, DatasetConnection], mode: _DataKind
) -> _Validation:
    """Queue through public resource and managed-device endpoints, then verify frozen capabilities.

    The draft-preview source digest, and the projected sidecar's byte binding from the database.
    """
    client, database = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    credential = await device(client, ws)
    runtime = f"/api/v1/workspaces/{ws}/runtimes/{credential['runnerId']}"
    assert (
        await client.put(
            runtime + "/grants",
            json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
        )
    ).status_code == 200
    assert (
        await client.put(
            runtime + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": False}
        )
    ).status_code == 200
    content = None
    required: dict[str, str | bool] = {"engineVersion": _ENGINE_VERSION, "compileAssets": True}
    if mode != "none":
        required["connectedDatasets"] = "2.0"
        document = {
            "schemaVersion": "1.0",
            "columns": {"label": "string"},
            "rows": [{"key": "one", "values": {"label": "synthetic"}}],
        }
        if mode == "http":
            actor = (await client.get("/api/v1/account")).json()["data"]["id"]
            dataset_deployment[REF] = connection().model_copy(
                update={"workspace_id": ws, "user_ids": [actor], "auth_kinds": ["NONE"]}
            )
            document = config()
            document["source"]["auth"] = {"kind": "NONE"}
            required["httpDatasets"] = "1.0"
        content = {"kind": "DATASET", "document": document}
    path = await create(client, ws, "engine-capability", content)
    preview, queued = await queue(client, path)
    return await _read_validation(
        database, credential, queued["id"], preview["sourceHash"], required
    )


async def _read_validation(
    database: Database,
    credential: dict[str, str],
    job_id: str,
    source_hash: str,
    required: dict[str, str | bool],
) -> _Validation:
    """Read the raw snapshot and projected sidecar from the saved validation job.

    Confirming both digests trace back to the same source identity received during preview.
    """
    alias = orm_alias(database.settings)
    job = await JobRow.objects.using(alias).aget(business_id=job_id)
    assert job.required_capabilities == required
    ws = job.workspace_id
    artifacts = ArtifactRow.objects.using(alias).filter(workspace_id=ws)
    original = await artifacts.aget(sha256=job.snapshot_hash)
    manifest = await artifacts.aget(sha256=job.manifest_hash)
    assert sha256(original.content).hexdigest() == job.snapshot_hash
    assert sha256(manifest.content).hexdigest() == job.manifest_hash
    frozen, assignment = json.loads(original.content), json.loads(manifest.content)
    assert asset_source_hash(frozen) == frozen["sourceHash"] == source_hash
    assert assignment["sourceHash"] == source_hash
    assert frozen["entryCaseVersionIds"] == []
    projected = await artifacts.aget(sha256=assignment["snapshotSha256"])
    assert sha256(projected.content).hexdigest() == assignment["snapshotSha256"]
    return _Validation(
        ws, job.business_id, source_hash, job.manifest_hash, projected.content, credential
    )


def _file_entry(path: str, content: bytes) -> dict[str, object]:
    """Compute digest and length from the actually uploaded file bytes, allowing the approved inventory.

    Compilation descriptor, and server-retained content to be cross-checked item by item.
    """
    return {"path": path, "sha256": sha256(content).hexdigest(), "sizeBytes": len(content)}


def _release_identity() -> dict[str, object]:
    """Construct a fixed synthetic version and dependencies referenced by both the compilation descriptor and inventory.

    Keeping the original files and release identity identical when capabilities change.
    """
    return {
        "engineVersion": _ENGINE_VERSION,
        "compilerVersion": _ENGINE_VERSION,
        "runnerSdkVersion": _ENGINE_VERSION,
        "dependencies": [
            {"name": "@veriq/runner-sdk", "version": _ENGINE_VERSION, "integrity": "synthetic-r09"}
        ],
    }


def _write_inventory(
    path: Path, features: dict[str, str], *, invalid_field: str | None = None
) -> str:
    """Save the file the real inventory reader reads and generate a single release digest.

    Clearly distinguishing a legal absence from an invalid version the original structure validation rejects.
    """
    engine = {
        **_release_identity(),
        **features,
        "files": [_file_entry(name, content) for name, content in _RELEASE_FILES],
    }
    inventory = {"schemaVersion": "1.0", "engines": [engine]}
    issues = validate_schema("ApprovedEngineInventoryV1", inventory)
    expected = [f"/engines/0/{invalid_field}"] if invalid_field is not None else []
    assert [issue["path"] for issue in issues] == expected
    path.write_bytes(canonical_bytes(inventory))
    return sha256(canonical_bytes(engine)).hexdigest()


def _claim_request(validation: _Validation) -> dict[str, object]:
    """Each new claim self-reports full connected support under a different request identifier.

    Confirming device declarations pass protocol negotiation but cannot substitute for operator proof.
    """
    request = claim_body(validation.credential)
    request["capabilities"] = {
        **request["capabilities"],
        "connectedDatasets": "2.0",
        "httpDatasets": "1.0",
    }
    return request


_CLAIM_REQUIRED_FIELDS = (
    ("static", "compilerConnectedDatasets"),
    ("static", "runnerSdkConnectedDatasets"),
    ("http", "compilerConnectedDatasets"),
    ("http", "runnerSdkConnectedDatasets"),
    ("http", "compilerHttpDatasets"),
    ("http", "runnerSdkHttpDatasets"),
)


@pytest.mark.parametrize(
    "requirement", _CLAIM_REQUIRED_FIELDS, ids=["-".join(r) for r in _CLAIM_REQUIRED_FIELDS]
)
@pytest.mark.parametrize("wrong_version", [False, True], ids=["missing", "wrong-version"])
async def test_server_claim_requires_approved_components(
    site: _Site,
    inventory_path: Path,
    dataset_deployment: dict[str, DatasetConnection],
    requirement: tuple[_DataKind, str],
    wrong_version: bool,
) -> None:
    """Reject a missing or mismatched approval declaration item by item.

    Verify the original job stays queued with no device attempt, then claim the same job with the complete inventory.
    """
    mode, field = requirement
    client, database = site
    validation = await _queue_validation(site, dataset_deployment, mode)
    full = dict(_CONNECTED if mode == "static" else _CONNECTED + _HTTP)
    incomplete = full.copy()
    if wrong_version:
        incomplete[field] = "9.0"
    else:
        del incomplete[field]
    _write_inventory(inventory_path, incomplete, invalid_field=field if wrong_version else None)
    response = await client.post(
        _CLAIM_PATH, json=_claim_request(validation), headers=auth(validation.credential)
    )
    assert response.status_code == 204
    settings = Settings(
        database_url="mysql://unused@localhost/veriq_test",
        public_url=str(client.base_url),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        dataset_connections=dataset_deployment,
        server_compiler_release_dir=str(inventory_path.parent),
    )
    assert await _claim(database, settings) is None
    alias = orm_alias(database.settings)
    job = await JobRow.objects.using(alias).aget(business_id=validation.job_id)
    assert (job.state, job.outcome) == ("QUEUED", None)
    assert job.server_compilation_id is None and job.server_compile_result is None
    assert job.active_attempt_id is None
    assert not await AttemptRow.objects.using(alias).filter(job_id=job.business_id).aexists()
    assert not await ResourceLeaseRow.objects.using(alias).aexists()
    assert not await CapacityPoolRow.objects.using(alias).filter(used__gt=0).aexists()
    _write_inventory(inventory_path, full)
    path = f"/api/v1/workspaces/{validation.workspace_id}/resources/{job.subject_id}"
    _, retry = await queue(client, path)
    assert retry["id"] == validation.job_id
    response = await client.post(
        _CLAIM_PATH, json=_claim_request(validation), headers=auth(validation.credential)
    )
    assert response.status_code == 204
    claim = await _claim(database, settings)
    assert claim is not None and claim.job_id == retry["id"]
    assert claim.snapshot["sourceHash"] == validation.source_hash


async def _upload_bundle(client: httpx.AsyncClient, validation: _Validation, claim: _Claim) -> str:
    """Formally upload synthetic files, frozen source, and an empty-entry plan through this attempt.

    Letting the completion service check the actually retained hashes and lengths.
    """
    members = dict(_RELEASE_FILES)
    members.update(
        {
            "source/asset-snapshot.json": validation.source_file,
            "metadata/expected-plans.json": canonical_bytes({"schemaVersion": "1.0", "cases": []}),
        }
    )
    for name, content in members.items():
        await upload(client, validation.credential, claim, content, name)
    bundle = {
        "schemaVersion": "1.0",
        "sourceHash": validation.source_hash,
        **_release_identity(),
        "entrypoints": [],
        "validationOnly": True,
        "files": [
            _file_entry(name, content)
            for name, content in members.items()
            if name != "engine/compiler.tgz"
        ],
    }
    assert not validate_schema("CompiledAssetBundle", bundle)
    return await upload(
        client, validation.credential, claim, canonical_bytes(bundle), "bundle.json", "MANIFEST"
    )


async def _finish(
    client: httpx.AsyncClient,
    validation: _Validation,
    claim: _Claim,
    bundle_hash: str,
    inventory_hash: str,
) -> httpx.Response:
    """Submit the completion manifest with a digest matching the current inventory entry; the frozen job.

    Uploaded artifacts, and lease proof stay bound to this completion request.
    """
    proof = {key: claim[key] for key in ("leaseToken", "fencingToken")}
    completion = {
        "schemaVersion": "1.0",
        "attemptId": claim["attemptId"],
        "jobManifestSha256": validation.manifest_hash,
        "kind": "VALIDATE",
        "businessOutcome": "PASSED",
        "cleanupStatus": "NOT_REQUIRED",
        "evidence": [],
        "requiredEvidence": [],
        "processStopped": True,
        "processStopScope": "NO_PROCESS_SPAWNED",
        "compiledBundleSha256": bundle_hash,
        "engineInventorySha256": inventory_hash,
    }
    manifest = await upload(
        client,
        validation.credential,
        claim,
        canonical_bytes(completion),
        "completion.json",
        "MANIFEST",
    )
    return await client.post(
        f"/api/v1/runtime/attempts/{claim['attemptId']}/finish",
        json={
            **proof,
            "kind": "VALIDATE",
            "outcome": "PASSED",
            "manifestSha256": manifest,
            "lastSequence": 0,
            "cleanupStatus": "NOT_REQUIRED",
        },
        headers=auth(validation.credential),
    )


async def _claim_and_activate(site: _Site, validation: _Validation) -> _Claim:
    """A managed validation attempt created by the old deployment continues to use the existing activation protocol.

    Retaining the original job manifest digest, device identity, and lease proof.
    """
    client, database = site
    claim: _Claim = await seed_historical_validation_attempt(
        database, validation.job_id, validation.credential["runnerId"], str(client.base_url)
    )
    assert claim["jobId"] == validation.job_id and claim["jobKind"] == "VALIDATE"
    assert claim["snapshotSha256"] == validation.manifest_hash
    activation = await client.post(
        f"/api/v1/runtime/attempts/{claim['attemptId']}/activate",
        json={key: claim[key] for key in ("leaseToken", "fencingToken")},
        headers=auth(validation.credential),
    )
    assert activation.status_code == 200
    return claim


async def _assert_no_receipt(site: _Site, validation: _Validation, receipt_path: str) -> None:
    """Use the workspace public endpoint and database together to confirm no receipt exists after rejection.

    Avoiding missing an early-written record just because the job has not shown a terminal state.
    """
    client, database = site
    unavailable = await client.get(receipt_path)
    assert unavailable.status_code == 409
    assert unavailable.json()["code"] == "VALIDATION_RECEIPT_UNAVAILABLE"
    assert (
        not await ValidationReceiptRow.objects.using(orm_alias(database.settings))
        .filter(job_id=validation.job_id)
        .aexists()
    )


@pytest.mark.parametrize(
    ("mode", "missing"),
    (("none", None), ("static", None), ("http", None), *_CLAIM_REQUIRED_FIELDS),
)
async def test_finish_rechecks_current_approved_components(
    site: _Site,
    inventory_path: Path,
    dataset_deployment: dict[str, DatasetConnection],
    mode: _DataKind,
    missing: str | None,
) -> None:
    """A claimed and activated job still needs current inventory support when issuing a receipt.

    After restoring the declaration, the same attempt and same compiled artifact should complete successfully.
    """
    client = site[0]
    validation = await _queue_validation(site, dataset_deployment, mode)
    full = dict({"none": (), "static": _CONNECTED, "http": _CONNECTED + _HTTP}[mode])
    full_hash = _write_inventory(inventory_path, full)
    claim = await _claim_and_activate(site, validation)
    bundle_hash = await _upload_bundle(client, validation, claim)
    receipt_path = (
        f"/api/v1/workspaces/{validation.workspace_id}/jobs/{validation.job_id}/validation-receipt"
    )
    if missing is not None:
        reduced_hash = _write_inventory(
            inventory_path, {key: value for key, value in full.items() if key != missing}
        )
        assert reduced_hash != full_hash
        result = await _finish(client, validation, claim, bundle_hash, reduced_hash)
        assert result.status_code == 409
        assert result.json()["code"] == "ENGINE_NOT_APPROVED"
        await _assert_no_receipt(site, validation, receipt_path)
        assert _write_inventory(inventory_path, full) == full_hash

    result = await _finish(client, validation, claim, bundle_hash, full_hash)
    assert result.status_code == 200, result.text
    assert result.json()["data"]["outcome"] == "PASSED"
    result = await client.get(receipt_path)
    assert result.status_code == 200, result.text
    data = result.json()["data"]
    assert data["sourceHash"] == validation.source_hash
    assert data["compiledBundleSha256"] == bundle_hash
    assert data["engineVersion"] == _ENGINE_VERSION
