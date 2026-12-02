"""凭据解析须核对尝试租约、固定的凭据版本及当前授权，覆盖传输层证明转换和与并发撤权共享的数据库锁。"""

from importlib import import_module
from datetime import timedelta
import pytest
from test_auth import setup, login
from test_workspace import workspace
from veriq_server.service import Problem, now


async def test_resolution_requires_current_verified_grant_and_exact_pin(site):
    """对受管尝试逐项撤去授权、使租约过期或改变版本，核对领域解析的拒绝条件。"""
    module = import_module("veriq_server.credentials.resolve")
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
    proof = module.VerifiedAttempt(
        workspace_id=ws,
        attempt_id="attempt",
        device_id="device",
        active=True,
        trust_status="MANAGED",
        credential_grant=True,
        membership_active=True,
        lease_until=now() + timedelta(seconds=60),
        fence=7,
        current_fence=7,
        identities=[role],
    )
    # 在领域测试中直接构造设备证明及其租约与围栏状态，确认有效证明可以解密，而密钥版本不符时请求被拒。
    from dataclasses import replace

    ring = import_module("veriq_server.credentials.crypto").Keyring(
        "primary", {"primary": bytes.fromhex("a" * 64)}
    )
    async with db.sessions() as session:
        assert await module.resolve_verified(
            session, proof, "business", secret["versionId"], ring
        ) == {"token": "synthetic"}
        for bad in [
            replace(proof, trust_status="USER_REGISTERED"),
            replace(proof, credential_grant=False),
            replace(proof, membership_active=False),
            replace(proof, active=False),
            replace(proof, current_fence=8),
            replace(proof, lease_until=now() - timedelta(seconds=1)),
            replace(proof, workspace_id="wrong"),
        ]:
            with pytest.raises(Problem):
                await module.resolve_verified(session, bad, "business", secret["versionId"], ring)
        with pytest.raises(Problem):
            await module.resolve_verified(session, proof, "business", "other-version", ring)
    await c.post(base + f"/credentials/business/versions/{secret['versionId']}/revoke", json={})
    async with db.sessions() as session:
        with pytest.raises(Problem, match="revoked"):
            await module.resolve_verified(session, proof, "business", secret["versionId"], ring)


async def test_internal_http_requires_and_forwards_typed_lease_proof(site, monkeypatch):
    """通过生产 Django ASGI 确认只有格式正确的证明头会以整数围栏值传到当前尝试校验器。"""
    from veriq_server import credential_drf
    from veriq_server.credentials.resolve import CredentialProofTransport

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
    """在签发事务持有适配器与凭据版本行锁时尝试并发撤权，事务结束后撤销适配器应阻止后续解密。"""
    from sqlalchemy import select
    from sqlalchemy.exc import OperationalError
    from veriq_server.auth.authorization import WorkspaceScope
    from veriq_server.credentials.crypto import Keyring
    from veriq_server.credentials.registry import IdentityRegistry
    from veriq_server.credentials.resolve import VerifiedAttempt, resolve_verified
    from veriq_server.db import AuthAdapterVersion, SecretVersion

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
    proof = VerifiedAttempt(
        workspace_id=ws,
        attempt_id="attempt",
        device_id="device",
        active=True,
        trust_status="MANAGED",
        credential_grant=True,
        membership_active=True,
        lease_until=now() + timedelta(seconds=60),
        fence=1,
        current_fence=1,
        identities=[role],
    )
    ring = Keyring("primary", {"primary": bytes.fromhex("a" * 64)})
    async with db.sessions.begin() as issuing:
        await IdentityRegistry().require_role(issuing, WorkspaceScope(ws), role)
        # 签发事务持锁时由另一事务尝试锁定适配器版本和密钥版本，两次尝试均须被拒，签发事务随后继续解密。
        for model, version in [
            (AuthAdapterVersion, adapter["versionId"]),
            (SecretVersion, secret["versionId"]),
        ]:
            async with db.sessions() as revoking:
                with pytest.raises(OperationalError) as blocked:
                    await revoking.execute(
                        select(model).where(model.id == version).with_for_update(nowait=True)
                    )
                # 另一事务用 NOWAIT 获取已持有的凭据版本行锁时须报告锁冲突，证明并发撤权无法绕过签发事务的锁定。
                assert blocked.value.orig.args[0] == 3572
                await revoking.rollback()
        assert await resolve_verified(issuing, proof, "business", secret["versionId"], ring) == {
            "token": "synthetic"
        }
    assert (
        await c.post(base + f"/auth-adapters/{adapter['versionId']}/revoke", json={})
    ).status_code == 200
    async with db.sessions() as later:
        with pytest.raises(Problem, match="unavailable"):
            await resolve_verified(later, proof, "business", secret["versionId"], ring)
