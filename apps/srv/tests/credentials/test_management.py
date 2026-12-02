"""通过工作区端点创建、轮换和撤销凭据版本，并检查编辑者的权限、适配器引用的归属和身份筛选结果。"""

from uuid import uuid4

from sqlalchemy import text
from test_auth import setup, login
from test_workspace import workspace, new_member, client


async def test_version_management_encrypts_never_echoes_and_revokes(site):
    """比较创建、列表响应及数据库密文中的合成令牌，轮换后须得到不同版本，重复撤销旧版本仍可成功。"""
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)

    base = f"/api/v1/workspaces/{ws}/credentials"
    value = {"token": "synthetic-super-secret-token"}
    denied = await c.post(
        base,
        json={"secretRef": "business", "value": value, "allowedIdentityIds": ["editor"]},
        headers={"X-VeriQ-Agent-Form": str(uuid4())},
    )
    assert denied.status_code == 404 and denied.json()["code"] == "AGENT_FORM_NOT_FOUND"
    first = await c.post(
        base, json={"secretRef": "business", "value": value, "allowedIdentityIds": ["editor"]}
    )
    assert first.status_code == 201, first.text
    version = first.json()["data"]["versionId"]
    assert value["token"] not in first.text
    listed = await c.get(base)
    assert listed.status_code == 200
    assert value["token"] not in listed.text
    async with db.sessions() as session:
        row = (
            await session.execute(
                text(
                    "SELECT ciphertext, nonce, key_id FROM veriq_secret_versions WHERE business_id=:id"
                ),
                {"id": version},
            )
        ).one()
        assert value["token"].encode() not in row.ciphertext
        assert len(row.nonce) == 12
        assert row.key_id == "primary"
    rotated = await c.post(
        base + "/business/versions",
        json={"value": {"token": "synthetic-rotated"}, "allowedIdentityIds": ["editor"]},
    )
    assert rotated.status_code == 201, rotated.text
    assert rotated.json()["data"]["versionId"] != version
    revoked = await c.post(base + f"/business/versions/{version}/revoke", json={})
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["data"]["revoked"] is True
    again = await c.post(base + f"/business/versions/{version}/revoke", json={})
    assert again.status_code == 200


async def test_credentials_require_current_environment_manager_and_workspace(site):
    """使用编辑者会话在所属及外部工作区尝试列出和创建凭据，并验证自报受管身份无法代替执行尝试证明。"""
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    other = await workspace(c, "other")
    await new_member(c, ws, role="EDITOR")
    async with client(c, "member@example.com") as editor:
        for target in [ws, other]:
            base = f"/api/v1/workspaces/{target}/credentials"
            assert (await editor.get(base)).status_code == 403
            assert (
                await editor.post(
                    base,
                    json={
                        "secretRef": "forbidden",
                        "value": {"token": "synthetic"},
                        "allowedIdentityIds": ["editor"],
                    },
                )
            ).status_code == 403
    # 请求体自报受管身份和工作区归属时仍缺少执行尝试证明，内部凭据解析应以对应错误码返回 403。
    response = await c.post(
        "/api/v1/runtime/attempts/11111111-1111-4111-8111-111111111111/credentials/resolve",
        json={"trustStatus": "MANAGED", "workspaceId": ws},
    )
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "ATTEMPT_PROOF_REQUIRED"


async def test_adapter_registry_rejects_code_and_cross_workspace_references(site):
    """登记声明式适配器后绑定本工作区的凭据版本，脚本配置、跨工作区引用、未授权身份及已撤销版本均须被拒。"""
    from veriq_server.credentials.registry import IdentityRegistry
    from veriq_server.auth.authorization import WorkspaceScope
    from veriq_server.service import Problem
    import pytest

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    other = await workspace(c, "other")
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
    response = await c.post(
        base + "/auth-adapters",
        json={
            "configuration": {
                "kind": "HTTP_BEARER",
                "identityPath": "/me",
                "identityPointer": "/id",
            }
        },
    )
    assert response.status_code == 201, response.text
    adapter = response.json()["data"]
    assert len(adapter["contentHash"]) == 64
    found = (
        await c.get(base + "/auth-adapters", params={"kind": "HTTP_BEARER", "q": "/me"})
    ).json()["data"]
    assert found["items"] == [adapter]
    assert (
        await c.post(
            base + "/auth-adapters", json={"configuration": {"kind": "SCRIPT", "source": "evil()"}}
        )
    ).status_code == 400
    role = {
        "roleKey": "editor",
        "authAdapterVersionId": adapter["versionId"],
        "secretRef": "business",
        "secretVersionId": secret["versionId"],
        "allowedIdentityIds": ["editor"],
    }
    async with db.sessions() as session:
        await IdentityRegistry().require_role(session, WorkspaceScope(ws), role)
        with pytest.raises(Problem):
            await IdentityRegistry().require_role(session, WorkspaceScope(other), role)
        with pytest.raises(Problem):
            await IdentityRegistry().require_role(
                session, WorkspaceScope(ws), {**role, "allowedIdentityIds": ["admin"]}
            )
    assert (
        await c.post(base + f"/credentials/business/versions/{secret['versionId']}/revoke", json={})
    ).status_code == 200
    async with db.sessions() as session:
        with pytest.raises(Problem, match="revoked"):
            await IdentityRegistry().require_role(session, WorkspaceScope(ws), role)
    href = f"/auth-adapters/{adapter['versionId']}/revoke"
    crossed = await c.post(f"/api/v1/workspaces/{other}" + href, json={})
    assert crossed.status_code == 404 and crossed.json()["code"] == "AUTH_ADAPTER_NOT_FOUND"
    disabled = await c.post(base + href, json={})
    assert disabled.json()["data"] == {**adapter, "revoked": True}


async def test_management_actions_reject_unsupported_methods_before_dispatch(site):
    """对凭据新增版本、撤销凭据和撤销适配器三个写入口发起 GET 请求，均应返回方法不受支持的状态码。"""
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    for suffix in [
        "/credentials/business/versions",
        "/credentials/business/versions/11111111-1111-4111-8111-111111111111/revoke",
        "/auth-adapters/11111111-1111-4111-8111-111111111111/revoke",
    ]:
        response = await c.get(f"/api/v1/workspaces/{ws}" + suffix)
        assert response.status_code == 405


async def test_identity_filter_matches_long_stored_value(site):
    """用写接口建立超过一百六十字符但契约允许的身份，凭据列表按原字符串精确查找且保留已有身份。"""
    client, _ = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    path = f"/api/v1/workspaces/{ws}/credentials"
    identity = "identity-" + "a" * 180
    created = await client.post(
        path,
        json={
            "secretRef": "long-identity",
            "value": {"token": "fixture"},
            "allowedIdentityIds": [identity],
        },
    )
    assert created.status_code == 201, created.text
    response = await client.get(path, params={"identityId": identity})
    assert response.status_code == 200, response.text
    page = response.json()["data"]
    assert (
        page["total"] == 1 and page["items"][0]["versionId"] == created.json()["data"]["versionId"]
    )
