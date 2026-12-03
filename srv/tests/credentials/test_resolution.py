"""Credential resolution must verify the attempt lease, the pinned credential version, and current authorization.

Covering transport-layer proof conversion and the database lock shared with concurrent revocation.
"""

import pytest
from test_auth import setup, login
from test_workspace import workspace
from srv.core.problem import Problem


async def test_internal_http_requires_and_forwards_typed_lease_proof(site, monkeypatch):
    """Through the production Django ASGI, confirm that only correctly formatted proof headers reach the current.

    Attempt validator with an integer fencing value.
    """
    from srv.credentials import credential_drf
    from srv.execution.attempt_proof import CredentialProofTransport

    client, _ = site
    seen: list[CredentialProofTransport] = []

    def deny_attempt(request, attempt_id, proof):
        seen.append(proof)
        raise Problem(403, "PROOF_CAPTURED", "Stop after verifying the proof DTO")

    monkeypatch.setattr(credential_drf, "require_native_attempt", deny_attempt)
    path = "/api/v1/runtime/attempts/11111111-1111-4111-8111-111111111111/credentials/resolve"
    missing = await client.post(path, json={})
    assert missing.status_code == 403 and missing.json()["code"] == "ATTEMPT_PROOF_REQUIRED"
    headers = {
        "Authorization": "Bearer synthetic-device-token",
        "X-VeriQ-Lease-Token": "synthetic-lease-token",
        "X-VeriQ-Fencing-Token": "7",
    }
    malformed = await client.post(path, json={}, headers={**headers, "X-VeriQ-Fencing-Token": "-1"})
    assert malformed.status_code == 400 and malformed.json()["code"] == "INVALID_ATTEMPT_PROOF"
    assert seen == []
    response = await client.post(path, json={}, headers=headers)
    assert response.status_code == 403 and response.json()["code"] == "PROOF_CAPTURED"
    assert response.headers["cache-control"] == "no-store"
    (proof,) = seen
    assert proof.authorization == "Bearer synthetic-device-token"
    assert proof.lease_token == "synthetic-lease-token"
    assert proof.fencing_token == 7
    assert "synthetic" not in repr(proof)


async def test_adapter_and_secret_authorization_lock_serializes_revocation(site):
    """Try concurrent revocation while the issuance transaction holds row locks on the adapter and credential version.

    After the transaction ends, revoking the adapter must prevent later decryption.
    """
    from asgiref.sync import async_to_sync
    from django.db import OperationalError

    from srv.credentials.crypto import EncryptedValue, Keyring
    from srv.credentials.models import AuthAdapterRow, CredentialVersionRow
    from srv.persistence.django_orm import orm_alias, run_orm_transaction
    from srv.resources.resource_references_orm import freeze_native_identities

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}"
    secret = (
        await c.post(
            base + "/credentials",
            json={
                "secretRef": "business",
                "value": {"token": "synthetic"},
                "allowedIdentityIds": ["editor"],
            },
        )
    ).json()["data"]
    adapter = (
        await c.post(
            base + "/auth-adapters",
            json={
                "configuration": {
                    "kind": "HTTP_BEARER",
                    "identityPath": "/me",
                    "identityPointer": "/id",
                }
            },
        )
    ).json()["data"]
    role = {
        "authAdapterVersionId": adapter["versionId"],
        "secretRef": "business",
        "secretVersionId": secret["versionId"],
        "allowedIdentityIds": ["editor"],
    }
    ring = Keyring("primary", {"primary": bytes.fromhex("a" * 64)})
    alias = orm_alias(db.settings)

    def verify_lock_and_decrypt():
        freeze_native_identities(alias, ws, [role])
        versions = (
            (AuthAdapterRow, adapter["versionId"]),
            (CredentialVersionRow, secret["versionId"]),
        )
        # The issuance transaction locks two actual physical rows. An independent connection attempting
        # an immediate lock must fail for both; the original transaction can then decrypt by exact version.
        for model, version in versions:

            def contend():
                model.objects.using(alias).select_for_update(nowait=True).get(
                    workspace_id=ws, business_id=version
                )

            with pytest.raises(OperationalError) as blocked:
                async_to_sync(run_orm_transaction)(alias, contend)
            assert blocked.value.args[0] == 3572
        row = CredentialVersionRow.objects.using(alias).get(
            workspace_id=ws, business_id=secret["versionId"]
        )
        return ring.decrypt(
            ws,
            row.secret_ref,
            row.business_id,
            EncryptedValue(row.key_id, row.nonce, row.ciphertext),
        )

    assert await run_orm_transaction(alias, verify_lock_and_decrypt) == {"token": "synthetic"}
    assert (
        await c.post(base + f"/auth-adapters/{adapter['versionId']}/revoke", json={})
    ).status_code == 200
    with pytest.raises(Problem, match="unavailable"):
        await run_orm_transaction(alias, lambda: freeze_native_identities(alias, ws, [role]))
