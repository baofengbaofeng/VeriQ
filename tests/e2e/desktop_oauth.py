"""桌面安装验收使用独立回环授权服务签发真实 JWT 并校验 PKCE，合成员工只在夹具中选择，生产资源鉴权不被替换。"""

import asyncio
import base64
import hashlib
import json
import time
from datetime import UTC, datetime
from hmac import compare_digest
import re
from uuid import uuid4
from urllib.parse import urlencode, urlsplit

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlalchemy import select
from tornado.httpserver import HTTPServer
from tornado.netutil import bind_sockets
from tornado.web import Application, RequestHandler

from veriq_server.auth.oauth import OAuthIdentity
from veriq_server.auth.oauth_settings import EmployeeOAuthSettings
from veriq_server.db import Database, OAuthGrant, User


class DesktopOAuth:
    """验收授权服务独立监听固定测试端口，授权家族、原始交互时间与上游撤销状态均由服务端夹具持有。"""

    def __init__(self, port=18892, *, probe_key: str | None = None):
        self.probe_key = probe_key
        self.sockets = bind_sockets(port, "127.0.0.1")
        self.origin = f"http://127.0.0.1:{self.sockets[0].getsockname()[1]}"
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
        self.public.update(kid="acceptance", alg="RS256", use="sig")
        self.codes = {}
        self.tokens = {}
        self.refreshes = {}
        self.revoked = set()
        self.settings = EmployeeOAuthSettings(
            issuer=self.origin,
            audience="veriq-api",
            client_id="desktop-acceptance",
            jwks_url=self.origin + "/keys",
            introspection_url=self.origin + "/introspect",
            introspection_client_id="fixture-resource",
            introspection_client_secret="fixture-only",
            subjects={"desktop-admin": "11111111-1111-4111-8111-111111111111"},
        )

    async def probe_session(
        self, db: Database, platform_origin: str, handler: RequestHandler, pinned: dict[str, str]
    ) -> None:
        """将真实请求摘要匹配到签发令牌并固定，用该原令牌请求真实平台，再分别核对同一授权的两个撤销位置。"""
        supplied = handler.request.headers.get("X-VeriQ-OAuth-Probe", "")
        if not self.probe_key or not compare_digest(supplied.encode(), self.probe_key.encode()):
            handler.set_status(404)
            return
        observed = handler.request.headers.get("X-VeriQ-OAuth-Access-SHA256", "")
        if not pinned and re.fullmatch(r"[0-9a-f]{64}", observed):
            matches = [
                token
                for token in self.tokens
                if compare_digest(hashlib.sha256(token.encode()).hexdigest(), observed)
            ]
            if len(matches) == 1:
                pinned[observed] = matches[0]
        access = pinned.get(observed)
        if access is None:
            handler.set_status(409)
            return
        claims = self.tokens[access]
        identity = OAuthIdentity(
            self.settings.subjects[claims["sub"]],
            claims["sub"],
            claims["grant_id"],
            claims["auth_time"],
            datetime.fromtimestamp(claims["exp"], UTC).replace(tzinfo=None),
            self.origin,
        )
        async with httpx.AsyncClient(trust_env=False) as client:
            response = await client.get(
                platform_origin + "/api/v1/auth/session",
                headers={"Authorization": "Bearer " + access},
            )
        async with db.sessions() as session:
            grant = await session.get(OAuthGrant, identity.key)
        handler.write(
            {
                "status": response.status_code,
                "employee": (
                    response.json()["data"]["user"]["email"]
                    if response.status_code == 200
                    else None
                ),
                "platformRevoked": grant.revoked if grant else None,
                "issuerRevoked": identity.grant_id in self.revoked,
            }
        )

    def start(self, db: Database, platform_origin: str):
        """仅夹具授权端点查询既有验收账号并映射 UUID，平台仍通过正式签名、实时 introspection 与共享会话校验请求。"""
        provider = self
        pinned: dict[str, str] = {}

        class Endpoint(RequestHandler):
            """所有授权端点只服务桌面安装验收，令牌不出现在重定向地址、日志或前端状态中，未知路径明确拒绝。"""

            async def get(self):
                if self.request.path == "/.well-known/openid-configuration":
                    self.write(
                        {
                            "issuer": provider.origin,
                            "authorization_endpoint": provider.origin + "/authorize",
                            "token_endpoint": provider.origin + "/token",
                            "revocation_endpoint": provider.origin + "/revoke",
                            "jwks_uri": provider.origin + "/keys",
                            "response_types_supported": ["code"],
                            "subject_types_supported": ["public"],
                            "id_token_signing_alg_values_supported": ["RS256"],
                            "token_endpoint_auth_methods_supported": ["none"],
                            "code_challenge_methods_supported": ["S256"],
                        }
                    )
                    return
                if self.request.path == "/keys":
                    self.write({"keys": [provider.public]})
                    return
                if self.request.path != "/authorize":
                    self.set_status(404)
                    return
                args = {
                    key: self.get_query_argument(key)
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
                assert args["client_id"] == provider.settings.client_id
                assert args["response_type"] == "code" and args["code_challenge_method"] == "S256"
                assert callback.scheme == "http" and callback.hostname == "127.0.0.1"
                assert (
                    callback.path == "/oauth/callback"
                    and not callback.query
                    and not callback.fragment
                )
                async with db.sessions() as session:
                    uid = await session.scalar(
                        select(User.id).where(User.email == "desktop-admin@example.com")
                    )
                assert uid
                provider.settings.subjects["desktop-admin"] = uid
                # 资源侧撤销屏障使用微秒，新的交互跨越当前秒后签发，不能把刷新时间伪装成重新登录时间。
                await asyncio.sleep(1.05)
                code = str(uuid4())
                provider.codes[code] = {
                    **args,
                    "grant_id": str(uuid4()),
                    "auth_time": int(time.time()),
                }
                self.redirect(
                    args["redirect_uri"] + "?" + urlencode({"code": code, "state": args["state"]})
                )

            async def post(self):
                if self.request.path == "/__probe/session":
                    await provider.probe_session(db, platform_origin, self, pinned)
                    return
                if self.request.path == "/introspect":
                    expected = (
                        "Basic " + base64.b64encode(b"fixture-resource:fixture-only").decode()
                    )
                    assert self.request.headers.get("Authorization") == expected
                    claims = provider.tokens.get(self.get_body_argument("token"), {})
                    self.write(
                        {
                            **claims,
                            "active": bool(claims) and claims["grant_id"] not in provider.revoked,
                        }
                    )
                    return
                if self.request.path == "/revoke":
                    grant = provider.refreshes.pop(self.get_body_argument("token"), None)
                    if grant:
                        provider.revoked.add(grant["grant_id"])
                    self.finish()
                    return
                assert self.request.path == "/token"
                assert self.get_body_argument("client_id") == provider.settings.client_id
                if self.get_body_argument("grant_type") == "authorization_code":
                    grant = provider.codes.pop(self.get_body_argument("code"))
                    challenge = (
                        base64.urlsafe_b64encode(
                            hashlib.sha256(
                                self.get_body_argument("code_verifier").encode()
                            ).digest()
                        )
                        .decode()
                        .rstrip("=")
                    )
                    assert challenge == grant["code_challenge"]
                    assert self.get_body_argument("redirect_uri") == grant["redirect_uri"]
                else:
                    assert self.get_body_argument("grant_type") == "refresh_token"
                    grant = provider.refreshes.pop(self.get_body_argument("refresh_token"))
                if grant["grant_id"] in provider.revoked:
                    self.set_status(400)
                    self.write({"error": "invalid_grant"})
                    return
                issued = int(time.time())
                claims = {
                    "iss": provider.origin,
                    "aud": "veriq-api",
                    "sub": "desktop-admin",
                    "client_id": provider.settings.client_id,
                    "scope": "openid veriq:employee",
                    "grant_id": grant["grant_id"],
                    "auth_time": grant["auth_time"],
                    "iat": issued,
                    "exp": issued + 300,
                }
                access = jwt.encode(
                    claims, provider.key, algorithm="RS256", headers={"kid": "acceptance"}
                )
                provider.tokens[access] = claims
                identity = jwt.encode(
                    {**claims, "aud": provider.settings.client_id, "nonce": grant["nonce"]},
                    provider.key,
                    algorithm="RS256",
                    headers={"kid": "acceptance"},
                )
                refresh = str(uuid4())
                provider.refreshes[refresh] = grant
                self.write(
                    {
                        "access_token": access,
                        "id_token": identity,
                        "refresh_token": refresh,
                        "expires_in": 300,
                        "token_type": "Bearer",
                    }
                )

        self.server = HTTPServer(Application([(r"/.*", Endpoint)]))
        self.server.add_sockets(self.sockets)

    async def close(self):
        """停止夹具时只关闭本服务拥有的监听和连接，避免验收结束后遗留授权进程或影响其他开发任务的服务。"""
        self.server.stop()
        await self.server.close_all_connections()
