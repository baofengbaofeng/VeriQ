"""用真实签名令牌及受控的标准 HTTP 响应核对员工资源鉴权，错误令牌不能借 Cookie 或缓存恢复访问。"""

import json
import time
from types import SimpleNamespace

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from pydantic import ValidationError

from veriq_server.auth.oauth import OAuthVerifier
from veriq_server.auth import oauth as oauth_module
from veriq_server.auth.oauth_settings import EmployeeOAuthSettings
from veriq_server.service import Problem


def configuration(**changes):
    """只使用专用夹具身份和公开示例地址构造适配器，不依赖本机真实账号、企业密钥或任何生产配置。"""
    return EmployeeOAuthSettings(
        **{
            "issuer": "https://identity.example",
            "audience": "veriq-api",
            "client_id": "veriq-desktop",
            "jwks_url": "https://identity.example/keys",
            "introspection_url": "https://identity.example/introspect",
            "introspection_client_id": "veriq-resource",
            "introspection_client_secret": "synthetic-only",
            "subjects": {"employee": "11111111-1111-4111-8111-111111111111"},
            **changes,
        }
    )


@pytest.fixture
def issuer():
    """使用实际 RSA 密钥签发资源 JWT，HTTP 替身只模拟授权服务响应，不绕过被测签名或声明验证。"""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
    jwk.update(kid="first", alg="RS256", use="sig")
    claims = {
        "iss": "https://identity.example",
        "aud": "veriq-api",
        "sub": "employee",
        "client_id": "veriq-desktop",
        "scope": "openid veriq:employee",
        "grant_id": "installation-one",
        "auth_time": int(time.time()) - 2,
        "iat": int(time.time()) - 1,
        "exp": int(time.time()) + 300,
    }
    state = {"active": True, "calls": 0, "keys_calls": 0, "claims": claims, "key": key, "jwk": jwk}

    def respond(request):
        if state.get("unavailable"):
            return httpx.Response(503)
        if request.url.path == "/keys":
            state["keys_calls"] += 1
            return httpx.Response(200, json={"keys": [state["jwk"]]})
        state["calls"] += 1
        return httpx.Response(200, json={"active": state["active"], **state["claims"]})

    state["client"] = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    return state


async def test_signed_employee_token_requires_live_introspection(issuer):
    verifier = OAuthVerifier(configuration(), client=issuer["client"])
    token = jwt.encode(issuer["claims"], issuer["key"], algorithm="RS256", headers={"kid": "first"})
    identity = await verifier.verify("Bearer " + token)
    assert identity.subject == "employee" and identity.grant_id == "installation-one"
    assert identity.user_id == "11111111-1111-4111-8111-111111111111"
    await verifier.verify("Bearer " + token)
    assert issuer["calls"] == 2
    issuer["active"] = False
    with pytest.raises(Problem) as denied:
        await verifier.verify("Bearer " + token)
    assert denied.value.status == 401


@pytest.mark.parametrize(
    "change",
    [
        {"aud": "another-api"},
        {"iss": "https://another.example"},
        {"scope": "openid"},
        {"client_id": "another-client"},
        {"exp": 1},
        {"sub": "unknown"},
        {"grant_id": ""},
        {"auth_time": None},
    ],
)
async def test_rejects_wrong_resource_or_employee_claims(issuer, change):
    claims = {**issuer["claims"], **change}
    token = jwt.encode(claims, issuer["key"], algorithm="RS256", headers={"kid": "first"})
    with pytest.raises(Problem):
        await OAuthVerifier(configuration(), client=issuer["client"]).verify("Bearer " + token)


async def test_introspection_cannot_change_the_signed_grant(issuer):
    token = jwt.encode(issuer["claims"], issuer["key"], algorithm="RS256", headers={"kid": "first"})
    issuer["claims"] = {**issuer["claims"], "grant_id": "another-installation"}
    with pytest.raises(Problem):
        await OAuthVerifier(configuration(), client=issuer["client"]).verify("Bearer " + token)


def test_adapter_configuration_rejects_untrusted_endpoint_and_account_mapping():
    for change in [
        {"issuer": "http://identity.example"},
        {"jwks_url": "https://user:secret@id.example"},
        {"subjects": {"employee": "not-a-user-id"}},
    ]:
        with pytest.raises(ValidationError):
            configuration(**change)


async def test_signature_and_symmetric_algorithm_are_rejected_before_introspection(issuer):
    """伪造签名即使声明完全匹配也不能取得员工身份，资源端只接纳选定的非对称算法，不把公钥当作对称密钥。"""
    forged = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    verifier = OAuthVerifier(configuration(), client=issuer["client"])
    for key, algorithm in [(forged, "RS256"), (b"synthetic-hmac-key-with-32-bytes!!", "HS256")]:
        token = jwt.encode(issuer["claims"], key, algorithm=algorithm, headers={"kid": "first"})
        with pytest.raises(Problem) as denied:
            await verifier.verify("Bearer " + token)
        assert denied.value.status == 401
    assert issuer["calls"] == 0


async def test_jwks_rotation_fetches_unknown_key_after_rate_limit(issuer, monkeypatch):
    """授权服务发布新公钥后新 kid 会触发受频率限制的读取，测试推进验证器时钟而不直接改写其私有缓存状态。"""
    clock = [100.0]
    monkeypatch.setattr(
        oauth_module, "time", SimpleNamespace(monotonic=lambda: clock[0], time=time.time)
    )
    verifier = OAuthVerifier(configuration(), client=issuer["client"])
    original = jwt.encode(
        issuer["claims"], issuer["key"], algorithm="RS256", headers={"kid": "first"}
    )
    expected = await verifier.verify("Bearer " + original)
    rotated = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(rotated.public_key()))
    issuer["jwk"] = {**public, "kid": "second", "alg": "RS256", "use": "sig"}
    token = jwt.encode(issuer["claims"], rotated, algorithm="RS256", headers={"kid": "second"})
    with pytest.raises(Problem):
        await verifier.verify("Bearer " + token)
    assert issuer["keys_calls"] == 1
    clock[0] += 2
    assert await verifier.verify("Bearer " + token) == expected
    assert issuer["keys_calls"] == 2


async def test_upstream_failure_never_uses_cached_positive_introspection(issuer):
    """公钥已缓存时身份服务故障仍使资源请求失败，上一轮成功的 introspection 不成为当前轮授权依据。"""
    verifier = OAuthVerifier(configuration(), client=issuer["client"])
    token = jwt.encode(issuer["claims"], issuer["key"], algorithm="RS256", headers={"kid": "first"})
    await verifier.verify("Bearer " + token)
    issuer["unavailable"] = True
    with pytest.raises(Problem) as denied:
        await verifier.verify("Bearer " + token)
    assert denied.value.status == 503


async def test_upstream_document_size_is_bounded(issuer):
    """授权服务返回超大文档时按固定上限拒绝解析，不能因为端点受信任便允许响应无限占用资源服务内存。"""
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(200, content=b" " * (256 * 1024 + 1))
        )
    ) as client:
        verifier = OAuthVerifier(configuration(), client=client)
        token = jwt.encode(
            issuer["claims"], issuer["key"], algorithm="RS256", headers={"kid": "first"}
        )
        with pytest.raises(Problem) as denied:
            await verifier.verify("Bearer " + token)
        assert denied.value.status == 503
