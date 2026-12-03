"""Browser SSO cases cover adapter registration, environment freezing, event proof.

Protected evidence paths on the real site.
"""

import json
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from test_auth import login, setup
from test_lease_mysql import auth, claim_body, device, queued_browser_jobs
from test_publish import create
from test_workspace import workspace

from srv.core.contracts import canonical_bytes
from srv.execution.models import AttemptRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.artifact_orm import store_native_artifact


async def _authenticated_site(site):
    """Installation and login establish a real platform session.

    The extra createdAt in the legacy bootstrap response is unrelated to the contract of the endpoint under test.
    """
    c, db = site
    async with httpx.AsyncClient(
        base_url=c.base_url, headers=c.headers, cookies=c.cookies
    ) as bootstrap:
        assert (await setup(bootstrap)).status_code == 201
        assert (await login(bootstrap)).status_code == 200
        c.headers["X-CSRF-Token"] = bootstrap.headers["X-CSRF-Token"]
        c.cookies.update(bootstrap.cookies)
    return c, db


@pytest.mark.parametrize("variant", ["valid", "missing_idp", "business_idp", "sso_fixture"])
async def test_sso_environment_preview_enforces_origin_scope_and_separate_fixture_identity(
    site, variant
):
    """Verify frozen-environment authorization through real registration and publish preview.

    Avoiding asserting identity-site and fixture boundaries only at browser runtime.
    """
    c, _ = await _authenticated_site(site)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}"
    fixture = Path(__file__).parents[3] / "packages/contracts/fixtures/browser-sso.json"
    configuration = json.loads(fixture.read_text(encoding="utf-8"))
    business = "https://employees.sso.test"
    if variant == "business_idp":
        configuration["idpOrigin"] = business
    registered = await c.post(base + "/auth-adapters", json={"configuration": configuration})
    assert registered.status_code == 201, registered.text
    credential = await c.post(
        base + "/credentials",
        json={
            "secretRef": "employee-sso",
            "value": {"username": "employee-test", "password": "fixture-password"},
            "allowedIdentityIds": ["editor"],
        },
    )
    assert credential.status_code == 201, credential.text
    identity = {
        "authAdapterVersionId": registered.json()["data"]["versionId"],
        "secretRef": "employee-sso",
        "secretVersionId": credential.json()["data"]["versionId"],
        "allowedIdentityIds": ["editor"],
    }
    origins = [business]
    if variant != "missing_idp":
        origins.append(configuration["idpOrigin"])
    environment = {
        "schemaVersion": "1.0",
        "baseURL": business,
        "apiBaseURL": business + "/api",
        "allowedOrigins": origins,
        "locale": "en-US",
        "timezone": "UTC",
        "roles": [{"roleKey": "editor", **identity}],
    }
    if variant == "sso_fixture":
        environment.update(fixtureBaseURL=business, fixtureIdentity=identity)
    path = await create(c, ws, "sso-env", {"kind": "ENVIRONMENT", "document": environment})
    preview = await c.get(path + "/validation-preview")
    if variant == "valid":
        assert preview.status_code == 200, preview.text
    else:
        assert preview.status_code == 422, preview.text
        expected = (
            "SSO_FIXTURE_UNSUPPORTED" if variant == "sso_fixture" else "SSO_ORIGIN_NOT_ALLOWED"
        )
        assert preview.json()["code"] == expected


@pytest.mark.parametrize("sso_selected", [True, False])
async def test_sso_execution_evidence_is_bound_to_the_selected_frozen_role(site, sso_selected):
    """Submit events and raw artifacts to the frozen role under a real lease.

    Verifying how the selected role's SSO configuration determines upload permission and historical authentication
    results.
    """
    c, db = await _authenticated_site(site)
    ws = await workspace(c)
    await queued_browser_jobs(c, db, ws, 1)
    credential = await device(c, ws)
    headers = auth(credential)
    claimed = await c.post(
        "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=headers
    )
    assert claimed.status_code == 200, claimed.text
    claim = claimed.json()["data"]
    endpoint = f"/api/v1/runtime/attempts/{claim['attemptId']}"
    proof = {name: claim[name] for name in ("leaseToken", "fencingToken")}
    activated = await c.post(endpoint + "/activate", json=proof, headers=headers)
    assert activated.status_code == 200, activated.text

    fixture = Path(__file__).parents[3] / "packages/contracts/fixtures/browser-sso.json"
    configuration = json.loads(fixture.read_text(encoding="utf-8"))
    sso_version = str(uuid4())
    snapshot = {
        "roleKey": "employee" if sso_selected else "reader",
        "environment": {
            "roles": [
                {"roleKey": "employee", "authAdapterVersionId": sso_version},
                {"roleKey": "reader", "authAdapterVersionId": str(uuid4())},
            ],
        },
        "authAdapters": [{"versionId": sso_version, "configuration": configuration}],
        "secretVersions": [{"secretRef": "unavailable", "versionId": str(uuid4())}],
    }
    alias = orm_alias(db.settings)

    def bind_snapshot():
        attempts = AttemptRow.objects.using(alias).filter(business_id=claim["attemptId"])
        attempt = attempts.get()
        digest = store_native_artifact(alias, ws, canonical_bytes(snapshot), attempt.created_by)
        assert attempts.update(snapshot_hash=digest) == 1

    await run_orm_transaction(alias, bind_snapshot, lock_installation=True)

    raw = b"synthetic evidence test"
    upload = await c.post(
        endpoint + "/artifact-uploads",
        json={
            **proof,
            "kind": "TRACE",
            "filename": "trace.zip",
            "contentType": "application/zip",
            "sha256": sha256(raw).hexdigest(),
            "sizeBytes": len(raw),
            "sensitivity": "CREDENTIAL_RESTRICTED",
        },
        headers=headers,
    )
    assert upload.status_code == (409 if sso_selected else 201), upload.text
    authentication = {
        "stage": "IDP",
        "outcome": "FAILED",
        "durationMs": 110,
        "errorCode": "SSO_CHALLENGE_REQUIRED",
    }
    event = {
        "schemaVersion": "1.0",
        "attemptId": claim["attemptId"],
        "sequence": 1,
        "timestamp": "2026-11-22T00:00:00Z",
        "type": "ATTEMPT_FINISHED",
        "payload": {
            "outcome": "ERROR",
            "cleanupStatus": "NOT_REQUIRED",
            "authentication": authentication,
        },
    }
    if sso_selected:
        passed_without_authentication = {
            **event,
            "payload": {"outcome": "PASSED", "cleanupStatus": "NOT_REQUIRED"},
        }
        rejected = await c.post(
            endpoint + "/events",
            json={**proof, "events": [passed_without_authentication]},
            headers=headers,
        )
        assert rejected.status_code == 409, rejected.text
    result = await c.post(endpoint + "/events", json={**proof, "events": [event]}, headers=headers)
    assert result.status_code == (200 if sso_selected else 409), result.text
    if sso_selected:
        history_path = f"/api/v1/workspaces/{ws}/attempts/{claim['attemptId']}/history"
        report = await c.get(history_path)
        assert report.status_code == 200, report.text
        item = report.json()["data"]["items"][0]
        assert item["valuesAvailable"] is False
        assert item["payload"]["authentication"] == authentication
