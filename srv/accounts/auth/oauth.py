"""员工资源令牌先经签名与实时 introspection 验证，再进入共享数据库会话；外部网络调用不持有业务事务锁。"""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, TYPE_CHECKING

import httpx
import jwt

from srv.accounts.auth.oauth_settings import EmployeeOAuthSettings
from srv.core.problem import Problem
from srv.core.token_digest import digest

if TYPE_CHECKING:
    pass


@dataclass(frozen=True)
class OAuthIdentity:
    """验证后的员工声明绑定原始授权时间和独立授权家族，令牌刷新不得改变撤销判定所用的身份字段。"""

    user_id: str
    subject: str
    grant_id: str
    auth_time: int
    expires_at: datetime
    issuer: str
    client_id: str | None = None

    @property
    def key(self) -> str:
        """数据库只保存不可重放的授权指纹，分隔采用规范数组编码，避免不同字段拼接产生相同授权身份。"""
        parts = [self.issuer, self.subject, self.grant_id]
        if self.client_id is not None:
            parts.extend(("mcp", self.client_id))
        return digest(json.dumps(parts, separators=(",", ":")))


class OAuthVerifier:
    """签名算法只接受非对称资源令牌，每次请求重新 introspection，短期公钥缓存不会把已撤销令牌缓存为有效。"""

    def __init__(
        self,
        settings: EmployeeOAuthSettings,
        *,
        client: httpx.AsyncClient | None = None,
        mcp_client_ids: tuple[str, ...] | None = None,
    ):
        """桌面继续使用固定客户端和旧授权指纹，MCP 则把令牌的客户端标识纳入授权家族指纹。"""
        self.settings = settings
        self.client = client
        self.mcp_profile = mcp_client_ids is not None
        self.allowed_clients = frozenset((settings.client_id, *(mcp_client_ids or ())))
        self._keys: list[dict[str, Any]] = []
        self._keys_until = 0.0
        self._last_fetch = 0.0
        self._lock = asyncio.Lock()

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

    async def verify(self, authorization: str) -> OAuthIdentity:
        """只认明确的 Bearer 资源令牌，校验签名和当前授权后返回不可变主体，失败路径不会尝试浏览器或设备身份。"""
        if not authorization.startswith("Bearer ") or not 1 <= len(authorization[7:]) <= 16384:
            raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee access token required")
        token, cfg = authorization[7:], self.settings
        try:
            header = jwt.get_unverified_header(token)
            kid, algorithm = header.get("kid"), header.get("alg")
            if (
                not isinstance(kid, str)
                or not 1 <= len(kid) <= 128
                or algorithm not in {"RS256", "ES256"}
            ):
                raise ValueError("Unsupported signing key")
            async with self._lock:
                matching = [key for key in self._keys if key.get("kid") == kid]
                if time.monotonic() >= self._keys_until or not matching:
                    # 未知 key 只能每秒刷新一次，正常缓存到期仍会取新公钥，避免伪造 kid 放大外部请求。
                    if time.monotonic() - self._last_fetch >= 1:
                        self._last_fetch = time.monotonic()
                        data = await self._json("GET", cfg.jwks_url)
                        keys = data.get("keys")
                        if not isinstance(keys, list) or len(keys) > 100:
                            raise ValueError("Invalid JWKS")
                        self._keys = [key for key in keys if isinstance(key, dict)]
                        self._keys_until = time.monotonic() + 300
                    matching = [key for key in self._keys if key.get("kid") == kid]
            if len(matching) != 1 or matching[0].get("use", "sig") != "sig":
                raise ValueError("Signing key unavailable")
            key = jwt.PyJWK.from_dict(matching[0], algorithm=algorithm)
            claims = jwt.decode(
                token,
                key.key,
                algorithms=[algorithm],
                audience=cfg.audience,
                issuer=cfg.issuer,
                options={"require": ["exp", "iat", "sub", "iss", "aud"]},
            )
            grant = claims.get(cfg.grant_claim)
            authorized_at = claims.get(cfg.auth_time_claim)
            subject = claims["sub"]
            client_id = claims.get("client_id", claims.get("azp"))
            if (
                not isinstance(grant, str)
                or not 1 <= len(grant) <= 256
                or type(authorized_at) is not int
                or authorized_at > time.time()
                or authorized_at < 0
                or authorized_at > claims["iat"]
                or not isinstance(client_id, str)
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
