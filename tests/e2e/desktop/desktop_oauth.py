"""Desktop installation acceptance uses an independent loopback authorization service.

It issues real JWTs and verifies PKCE; synthetic employees are selected only in the fixture, and production
resource authorization is not replaced.
"""

import asyncio
import base64
import hashlib
import json
import re
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from hmac import compare_digest
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from django.apps import apps

from desktop_http import LoopbackServer, Request, Response

from srv.accounts.auth.oauth import OAuthIdentity
from srv.accounts.auth.oauth_settings import EmployeeOAuthSettings
from srv.persistence.django_orm import run_orm_transaction


class MissingArgument(ValueError):
    """Separate client errors for missing required parameters from fixture-internal missing-grant exceptions.

    Keep the original response status for both error classes.
    """


def argument(parameters: dict[str, list[str]], name: str) -> str:
    """Keep taking the last value for duplicate parameters and trimming surrounding whitespace.

    When a required field is missing, report a clear request-parameter error upward.
    """
    values = parameters.get(name)
    if values is None:
        raise MissingArgument(name)
    return values[-1].strip()


@dataclass
class IssuedGrants:
    """Keep authorization codes, access and refresh tokens and revocations with their issuing fixture."""

    codes: dict = field(default_factory=dict)
    tokens: dict = field(default_factory=dict)
    refreshes: dict = field(default_factory=dict)
    revoked: set = field(default_factory=set)
    pinned: dict[str, str] = field(default_factory=dict)


class DesktopOAuth:
    """The acceptance authorization service listens independently on a fixed test port.

    Grant families, original interaction times, and upstream revocation state are held by the server fixture.
    """

    def __init__(self, port=18892, *, probe_key: str | None = None):
        self.probe_key = probe_key
        self.server = LoopbackServer(self.respond, port)
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
        self.public.update(kid="acceptance", alg="RS256", use="sig")
        self.grants = IssuedGrants()
        self.platform: tuple[str, str] | None = None
        self.settings = EmployeeOAuthSettings(
            issuer=self.server.origin,
            audience="veriq-api",
            client_id="desktop-acceptance",
            jwks_url=self.server.origin + "/keys",
            introspection_url=self.server.origin + "/introspect",
            introspection_client_id="fixture-resource",
            introspection_client_secret="fixture-only",
            subjects={"desktop-admin": "11111111-1111-4111-8111-111111111111"},
        )

    async def probe_session(self, request: Request) -> Response:
        """Match the real request digest to an issued token and pin it, then request the real platform with that token.

        Verify the two revocation locations for the same grant separately.
        """
        supplied = request.header("X-VeriQ-OAuth-Probe")
        if not self.probe_key or not compare_digest(supplied.encode(), self.probe_key.encode()):
            return Response(status=404)
        observed = request.header("X-VeriQ-OAuth-Access-SHA256")
        if not self.grants.pinned and re.fullmatch(r"[0-9a-f]{64}", observed):
            matches = [
                token
                for token in self.grants.tokens
                if compare_digest(hashlib.sha256(token.encode()).hexdigest(), observed)
            ]
            if len(matches) == 1:
                self.grants.pinned[observed] = matches[0]
        access = self.grants.pinned.get(observed)
        if access is None:
            return Response(status=409)
        claims = self.grants.tokens[access]
        identity = OAuthIdentity(
            self.settings.subjects[claims["sub"]],
            claims["sub"],
            claims["grant_id"],
            claims["auth_time"],
            datetime.fromtimestamp(claims["exp"], UTC).replace(tzinfo=None),
            self.server.origin,
        )
        assert self.platform is not None
        alias, origin = self.platform
        async with httpx.AsyncClient(trust_env=False) as client:
            response = await client.get(
                origin + "/api/v1/auth/session",
                headers={"Authorization": "Bearer " + access},
            )

        def platform_revoked() -> bool | None:
            return (
                apps.get_model("veriq_accounts", "GrantRow")
                .objects.using(alias)
                .filter(key=identity.key)
                .values_list("revoked", flat=True)
                .first()
            )

        revoked = await run_orm_transaction(alias, platform_revoked)
        return Response(
            {
                "status": response.status_code,
                "employee": (
                    response.json()["data"]["user"]["email"]
                    if response.status_code == 200
                    else None
                ),
                "platformRevoked": revoked,
                "issuerRevoked": identity.grant_id in self.grants.revoked,
            }
        )

    async def start(self, alias: str, platform_origin: str) -> None:
        """Only the fixture authorization endpoint queries the existing acceptance account and maps its UUID.

        The platform still validates requests through official signatures, live introspection, and shared sessions.
        """
        self.platform = alias, platform_origin
        await self.server.start()

    async def respond(self, request: Request) -> Response:
        """Dispatch authorization fixture requests by HTTP method.

        A parameter-read failure returns a client error, while unexpected acceptance assertions are still
        reported by the listener.
        """
        try:
            if request.method == "GET":
                return await self.get(request)
            if request.method == "POST":
                return await self.post(request)
        except (MissingArgument, UnicodeError):
            return Response(status=400)
        return Response(status=405)

    async def get(self, request: Request) -> Response:
        """Provide issuer discovery, verification keys, and the browser authorization redirect.

        After validating callback and PKCE parameters, issue a single-use authorization code to the fixture account.
        """
        if request.path == "/.well-known/openid-configuration":
            return Response(
                {
                    "issuer": self.server.origin,
                    "authorization_endpoint": self.server.origin + "/authorize",
                    "token_endpoint": self.server.origin + "/token",
                    "revocation_endpoint": self.server.origin + "/revoke",
                    "jwks_uri": self.server.origin + "/keys",
                    "response_types_supported": ["code"],
                    "subject_types_supported": ["public"],
                    "id_token_signing_alg_values_supported": ["RS256"],
                    "token_endpoint_auth_methods_supported": ["none"],
                    "code_challenge_methods_supported": ["S256"],
                }
            )
        if request.path == "/keys":
            return Response({"keys": [self.public]})
        if request.path != "/authorize":
            return Response(status=404)
        query = parse_qs(request.query.decode("ascii"), keep_blank_values=True, errors="strict")
        args = {
            key: argument(query, key)
            for key in (
                "client_id",
                "response_type",
                "redirect_uri",
                "code_challenge",
                "code_challenge_method",
                "state",
                "nonce",
            )
        }
        callback = urlsplit(args["redirect_uri"])
        assert args["client_id"] == self.settings.client_id
        assert args["response_type"] == "code" and args["code_challenge_method"] == "S256"
        assert callback.scheme == "http" and callback.hostname == "127.0.0.1"
        assert callback.path == "/oauth/callback" and not callback.query and not callback.fragment

        assert self.platform is not None
        alias, _ = self.platform

        def employee_id() -> str | None:

            return (
                apps.get_model("veriq_accounts", "EmployeeRow")
                .objects.using(alias)
                .filter(email="desktop-admin@example.com")
                .values_list("business_id", flat=True)
                .first()
            )

        uid = await run_orm_transaction(alias, employee_id)
        assert uid
        self.settings.subjects["desktop-admin"] = uid
        # The resource-side revocation barrier uses microseconds; issue after the new interaction crosses the current
        # second, so refresh time cannot masquerade as re-login time.
        await asyncio.sleep(1.05)
        code = str(uuid4())
        self.grants.codes[code] = {
            **args,
            "grant_id": str(uuid4()),
            "auth_time": int(time.time()),
        }
        location = args["redirect_uri"] + "?" + urlencode({"code": code, "state": args["state"]})
        return Response(status=302, location=location)

    async def post(self, request: Request) -> Response:
        """Parse authorization forms and probe requests, exchanging tokens after validating the client and PKCE.

        Record the same grant family for rotation and upstream revocation.
        """
        if request.path == "/__probe/session":
            return await self.probe_session(request)
        form = {}
        media_type = request.header("Content-Type").partition(";")[0].strip().lower()
        if media_type == "application/x-www-form-urlencoded":
            form = parse_qs(request.body.decode("utf-8"), keep_blank_values=True, errors="strict")
        if request.path == "/introspect":
            expected = "Basic " + base64.b64encode(b"fixture-resource:fixture-only").decode()
            assert request.header("Authorization") == expected
            claims = self.grants.tokens.get(argument(form, "token"), {})
            return Response(
                {
                    **claims,
                    "active": bool(claims) and claims["grant_id"] not in self.grants.revoked,
                }
            )
        if request.path == "/revoke":
            grant = self.grants.refreshes.pop(argument(form, "token"), None)
            if grant:
                self.grants.revoked.add(grant["grant_id"])
            return Response()
        assert request.path == "/token"
        assert argument(form, "client_id") == self.settings.client_id
        if argument(form, "grant_type") == "authorization_code":
            grant = self.grants.codes.pop(argument(form, "code"))
            challenge = (
                base64.urlsafe_b64encode(
                    hashlib.sha256(argument(form, "code_verifier").encode()).digest()
                )
                .decode()
                .rstrip("=")
            )
            assert challenge == grant["code_challenge"]
            assert argument(form, "redirect_uri") == grant["redirect_uri"]
        else:
            assert argument(form, "grant_type") == "refresh_token"
            grant = self.grants.refreshes.pop(argument(form, "refresh_token"))
        if grant["grant_id"] in self.grants.revoked:
            return Response({"error": "invalid_grant"}, status=400)
        issued = int(time.time())
        claims = {
            "iss": self.server.origin,
            "aud": "veriq-api",
            "sub": "desktop-admin",
            "client_id": self.settings.client_id,
            "scope": "openid veriq:employee",
            "grant_id": grant["grant_id"],
            "auth_time": grant["auth_time"],
            "iat": issued,
            "exp": issued + 300,
        }
        access = jwt.encode(
            claims,
            self.key,
            algorithm="RS256",
            headers={"kid": "acceptance"},
        )
        self.grants.tokens[access] = claims
        identity = jwt.encode(
            {
                **claims,
                "aud": self.settings.client_id,
                "nonce": grant["nonce"],
            },
            self.key,
            algorithm="RS256",
            headers={"kid": "acceptance"},
        )
        refresh = str(uuid4())
        self.grants.refreshes[refresh] = grant
        return Response(
            {
                "access_token": access,
                "id_token": identity,
                "refresh_token": refresh,
                "expires_in": 300,
                "token_type": "Bearer",
            }
        )

    async def close(self) -> None:
        """When stopping the fixture, close only the listeners and connections owned by this service.

        This avoids leaving authorization processes after acceptance or affecting other development tasks' services.
        """
        await self.server.close()
