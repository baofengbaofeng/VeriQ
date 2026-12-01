"""员工资源令牌先经签名与实时 introspection 验证，再进入共享数据库会话；外部网络调用不持有业务事务锁。"""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, TYPE_CHECKING
from uuid import uuid4

import httpx
import jwt
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .oauth_settings import EmployeeOAuthSettings
from ..audit_context import audit_request, bind_authenticated_actor
from ..service import Problem, digest, lock_installation, now
from ..settings import Settings

if TYPE_CHECKING:
    from ..db import Database, User, UserSession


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


async def establish_employee(db: Database, settings: Settings, identity: OAuthIdentity) -> str:
    """首次授权与撤销在相同安装锁内串行，未登记旧授权也必须通过账号撤销界限，墓碑永不隐式复活。"""
    with audit_request():
        return await _establish_employee(db, settings, identity)


async def _establish_employee(db: Database, settings: Settings, identity: OAuthIdentity) -> str:
    """维护共享会话，并在退出审计作用域前提交首次登记。"""
    from ..db import OAuthGrant, User, UserSession

    async with db.sessions.begin() as session:
        await lock_installation(session)
        user = await session.get(User, identity.user_id)
        clock = (await session.execute(select(func.utc_timestamp(6)))).scalar_one()
        authenticated = datetime.fromtimestamp(identity.auth_time, UTC).replace(tzinfo=None)
        if (
            not user
            or user.disabled
            or identity.expires_at <= clock
            or (
                user.oauth_revoked_before is not None and authenticated <= user.oauth_revoked_before
            )
        ):
            raise Problem(
                401, "OAUTH_REAUTHENTICATION_REQUIRED", "New employee authorization required"
            )
        grant = await session.get(OAuthGrant, identity.key)
        if grant is not None:
            if (
                grant.revoked
                or grant.user_id != user.id
                or grant.authenticated_at != authenticated
                or grant.expires_at <= clock
                or not await session.get(UserSession, grant.session_id)
            ):
                raise Problem(
                    401, "OAUTH_REAUTHENTICATION_REQUIRED", "New employee authorization required"
                )
            return grant.session_id
        session_id = str(uuid4())
        expires = min(
            clock + timedelta(hours=settings.session_hours),
            authenticated + timedelta(hours=settings.session_hours),
        )
        if expires <= clock:
            raise Problem(
                401, "OAUTH_REAUTHENTICATION_REQUIRED", "New employee authorization required"
            )
        bind_authenticated_actor("USER", user.id)
        session.add(
            UserSession(
                id=session_id,
                user_id=user.id,
                token_hash=digest("oauth:" + identity.key),
                created_at=clock,
                expires_at=expires,
                browser="ELECTRON" if identity.client_id is None else "OTHER",
                last_active_at=clock,
            )
        )
        await session.flush()
        session.add(
            OAuthGrant(
                key=identity.key,
                user_id=user.id,
                session_id=session_id,
                authenticated_at=authenticated,
                expires_at=expires,
                revoked=False,
            )
        )
        return session_id


async def resolve_employee(
    session: AsyncSession, identity: OAuthIdentity, session_id: str
) -> tuple[User, UserSession]:
    """业务事务中仅重查共享数据库状态和原始授权时间，不持锁等待外部服务，也不把刷新令牌当作新交互授权。"""
    from ..db import OAuthGrant, User, UserSession

    row = (
        await session.execute(
            select(User, UserSession, OAuthGrant)
            .join(UserSession, UserSession.user_id == User.id)
            .join(OAuthGrant, OAuthGrant.session_id == UserSession.id)
            .where(
                User.id == identity.user_id,
                UserSession.id == session_id,
                OAuthGrant.key == identity.key,
                OAuthGrant.revoked.is_(False),
                User.disabled.is_(False),
                UserSession.expires_at > func.utc_timestamp(6),
            )
        )
    ).first()
    if (
        not row
        or identity.expires_at <= now()
        or (
            row[0].oauth_revoked_before is not None
            and row[2].authenticated_at <= row[0].oauth_revoked_before
        )
    ):
        raise Problem(401, "AUTHENTICATION_REQUIRED", "Employee authorization has ended")
    return row[0], row[1]
