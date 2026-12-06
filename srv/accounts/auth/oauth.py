"""Employee resource tokens are validated by signature and live introspection.

After that they enter a shared database session; external network calls do not hold business
transaction locks.
"""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import httpx
import jwt

from srv.accounts.auth.oauth_settings import EmployeeOAuthSettings
from srv.core.problem import Problem
from srv.core.token_digest import digest


@dataclass(frozen=True)
class OAuthIdentity:
    """The validated employee claims bind the original authorization time and an independent grant family.

    Token refresh must not change the identity fields used for revocation decisions.
    """

    user_id: str
    subject: str
    grant_id: str
    auth_time: int
    expires_at: datetime
    issuer: str
    client_id: str | None = None

    @property
    def key(self) -> str:
        """The database only stores a non-replayable authorization fingerprint.

        Separators use canonical array encoding, so concatenating different fields cannot produce the
        same authorization identity.
        """
        parts = [self.issuer, self.subject, self.grant_id]
        if self.client_id is not None:
            parts.extend(("mcp", self.client_id))
        return digest(json.dumps(parts, separators=(",", ":")))


@dataclass
class _SigningKeys:
    """Cache only public keys and serialize refreshes across concurrent token checks."""

    entries: list[dict[str, Any]] = field(default_factory=list)
    expires: float = 0.0
    last_fetch: float = 0.0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


# Callers must pass through both signature and introspection checks in the single verification operation.
class OAuthVerifier:  # pylint: disable=too-few-public-methods
    """The signing algorithm only accepts asymmetric resource tokens.

    Introspection runs again on every request, and the short-lived public-key cache never makes a
    revoked token appear valid.
    """

    def __init__(
        self,
        settings: EmployeeOAuthSettings,
        *,
        client: httpx.AsyncClient | None = None,
        mcp_client_ids: tuple[str, ...] | None = None,
    ):
        """Desktop keeps using the fixed client and old grant fingerprint.

        MCP includes the token's client identifier in the grant-family fingerprint.
        """
        self.settings = settings
        self.client = client
        self.mcp_profile = mcp_client_ids is not None
        self.allowed_clients = frozenset((settings.client_id, *(mcp_client_ids or ())))
        self._keys = _SigningKeys()

    async def _json(self, method: str, url: str, **kwargs: Any) -> dict[str, Any]:
        client = self.client or httpx.AsyncClient(
            timeout=5, follow_redirects=False, trust_env=False
        )
        try:
            async with client.stream(method, url, **kwargs) as response:
                if response.status_code != 200:
                    raise Problem(503, "OAUTH_UNAVAILABLE", "Identity verification is unavailable")
                payload = bytearray()
                async for chunk in response.aiter_bytes():
                    payload.extend(chunk)
                    if len(payload) > 256 * 1024:
                        raise ValueError("OAuth response exceeds limit")
                result = json.loads(payload)
                if not isinstance(result, dict):
                    raise ValueError("OAuth response is not an object")
                return result
        except (httpx.HTTPError, ValueError, RecursionError):
            raise Problem(
                503, "OAUTH_UNAVAILABLE", "Identity verification is unavailable"
            ) from None
        finally:
            if self.client is None:
                await client.aclose()

    async def _signed_claims(self, token: str) -> dict[str, Any]:
        """Resolve the pinned signing algorithm and verify JWT issuer, audience and expiration."""
        header = jwt.get_unverified_header(token)
        kid, algorithm = header.get("kid"), header.get("alg")
        if (
            not isinstance(kid, str)
            or not 1 <= len(kid) <= 128
            or algorithm not in {"RS256", "ES256"}
        ):
            raise ValueError("Unsupported signing key")
        async with self._keys.lock:
            matching = [key for key in self._keys.entries if key.get("kid") == kid]
            if time.monotonic() >= self._keys.expires or not matching:
                # An unknown key triggers at most one refresh per second; normal cache expiry
                # still fetches new public keys, preventing forged kids from amplifying external
                # requests.
                if time.monotonic() - self._keys.last_fetch >= 1:
                    self._keys.last_fetch = time.monotonic()
                    data = await self._json("GET", self.settings.jwks_url)
                    keys = data.get("keys")
                    if not isinstance(keys, list) or len(keys) > 100:
                        raise ValueError("Invalid JWKS")
                    self._keys.entries = [key for key in keys if isinstance(key, dict)]
                    self._keys.expires = time.monotonic() + 300
                matching = [key for key in self._keys.entries if key.get("kid") == kid]
        if len(matching) != 1 or matching[0].get("use", "sig") != "sig":
            raise ValueError("Signing key unavailable")
        key = jwt.PyJWK.from_dict(matching[0], algorithm=algorithm)
        return jwt.decode(
            token,
            key.key,
            algorithms=[algorithm],
            audience=self.settings.audience,
            issuer=self.settings.issuer,
            options={"require": ["exp", "iat", "sub", "iss", "aud"]},
        )

    async def verify(self, authorization: str) -> OAuthIdentity:
        """Accept only an explicit Bearer resource token.

        Return an immutable subject after validating the signature and current grant; failure paths
        never fall back to browser or device identities.
        """
        if not authorization.startswith("Bearer ") or not 1 <= len(authorization[7:]) <= 16384:
            raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee access token required")
        token, cfg = authorization[7:], self.settings
        try:
            claims = await self._signed_claims(token)
            grant = claims.get(cfg.grant_claim)
            authorized_at = claims.get(cfg.auth_time_claim)
            subject = claims["sub"]
            client_id = claims.get("client_id", claims.get("azp"))
            if not isinstance(grant, str) or not 1 <= len(grant) <= 256:
                raise ValueError("Employee grant is invalid")
            if (
                not isinstance(authorized_at, int)
                or isinstance(authorized_at, bool)
                or not 0 <= authorized_at <= time.time()
                or authorized_at > claims["iat"]
            ):
                raise ValueError("Employee grant is invalid")
            if (
                not isinstance(client_id, str)
                or client_id not in self.allowed_clients
                or cfg.scope not in str(claims.get("scope", "")).split()
                or subject not in cfg.subjects
            ):
                raise ValueError("Employee grant is invalid")
            live = await self._json(
                "POST",
                cfg.introspection_url,
                data={"token": token},
                auth=(
                    cfg.introspection_client_id,
                    cfg.introspection_client_secret.get_secret_value(),
                ),
            )
            if live.get("active") is not True:
                raise ValueError("Grant is inactive")
            for name in ("sub", cfg.grant_claim, cfg.auth_time_claim, "aud", "exp"):
                if live.get(name) != claims.get(name):
                    raise ValueError("Introspection disagrees with signed token")
            if (
                live.get("client_id", live.get("azp")) != client_id
                or cfg.scope not in str(live.get("scope", "")).split()
            ):
                raise ValueError("Introspection scope is invalid")
            return OAuthIdentity(
                cfg.subjects[subject],
                subject,
                grant,
                authorized_at,
                datetime.fromtimestamp(claims["exp"], UTC).replace(tzinfo=None),
                cfg.issuer,
                client_id if self.mcp_profile else None,
            )
        except (jwt.PyJWTError, ValueError, TypeError, KeyError, OverflowError):
            raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee access token is invalid") from None
