"""Verify employee resource authorization with real signed tokens and controlled standard HTTP responses.

A bad token cannot regain access through a cookie or cache.
"""

import json
import time
from types import SimpleNamespace

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from pydantic import ValidationError

from srv.accounts.auth.oauth import OAuthVerifier
from srv.accounts.auth import oauth as oauth_module
from srv.accounts.auth.oauth_settings import EmployeeOAuthSettings
from srv.core.problem import Problem


def configuration(**changes):
    """Construct the adapter using only fixture-specific identities and public example addresses.

    Depending on no real local account, enterprise key, or production configuration.
    """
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
    """Sign resource JWTs with actual RSA keys; the HTTP stand-in only simulates authorization-service responses.

    Does not bypass the signature or claim verification under test.
    """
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
    """A forged signature cannot obtain an employee identity even with exactly matching claims.

    The resource side accepts only the selected asymmetric algorithm and does not treat the public key as a symmetric
    key.
    """
    forged = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    verifier = OAuthVerifier(configuration(), client=issuer["client"])
    for key, algorithm in [(forged, "RS256"), (b"synthetic-hmac-key-with-32-bytes!!", "HS256")]:
        token = jwt.encode(issuer["claims"], key, algorithm=algorithm, headers={"kid": "first"})
        with pytest.raises(Problem) as denied:
            await verifier.verify("Bearer " + token)
        assert denied.value.status == 401
    assert issuer["calls"] == 0


async def test_jwks_rotation_fetches_unknown_key_after_rate_limit(issuer, monkeypatch):
    """After the authorization service publishes a new public key, a new kid triggers a rate-limited fetch.

    The test advances the verifier clock rather than directly rewriting its private cache state.
    """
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
    """When the public key is cached, an identity-service failure still fails the resource request.

    A previous successful introspection does not become authorization evidence for the current round.
    """
    verifier = OAuthVerifier(configuration(), client=issuer["client"])
    token = jwt.encode(issuer["claims"], issuer["key"], algorithm="RS256", headers={"kid": "first"})
    await verifier.verify("Bearer " + token)
    issuer["unavailable"] = True
    with pytest.raises(Problem) as denied:
        await verifier.verify("Bearer " + token)
    assert denied.value.status == 503


async def test_upstream_document_size_is_bounded(issuer):
    """When the authorization service returns an oversized document, reject parsing at a fixed limit.

    A trusted endpoint cannot allow a response to consume resource-service memory without bound.
    """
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
