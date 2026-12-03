"""桌面安装验收使用独立回环授权服务签发真实 JWT 并校验 PKCE，合成员工只在夹具中选择，生产资源鉴权不被替换。"""

import asyncio
import base64
import hashlib
import json
import re
import time
from datetime import UTC, datetime
from hmac import compare_digest
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from desktop_http import LoopbackServer, Request, Response

from srv.accounts.auth.oauth import OAuthIdentity
from srv.accounts.auth.oauth_settings import EmployeeOAuthSettings
from srv.persistence.django_orm import run_orm_transaction


class MissingArgument(ValueError):
    """将缺少必填参数的客户端错误和夹具内部缺少授权记录的异常分开，保持两类错误原有响应状态。"""


def argument(parameters: dict[str, list[str]], name: str) -> str:
    """保留重复参数取末值及去除首尾空格的行为，缺少必填字段时向上报告明确的请求参数错误。"""
    values = parameters.get(name)
    if values is None:
        raise MissingArgument(name)
    return values[-1].strip()


class DesktopOAuth:
    """验收授权服务独立监听固定测试端口，授权家族、原始交互时间与上游撤销状态均由服务端夹具持有。"""

    def __init__(self, port=18892, *, probe_key: str | None = None):
        self.probe_key = probe_key
        self.server = LoopbackServer(self.respond, port)
        self.origin = self.server.origin
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
        self.public.update(kid="acceptance", alg="RS256", use="sig")
        self.codes = {}
        self.tokens = {}
        self.refreshes = {}
        self.revoked = set()
        self.pinned: dict[str, str] = {}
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

    async def probe_session(self, request: Request) -> Response:
        """将真实请求摘要匹配到签发令牌并固定，用该原令牌请求真实平台，再分别核对同一授权的两个撤销位置。"""
        supplied = request.header("X-VeriQ-OAuth-Probe")
        if not self.probe_key or not compare_digest(supplied.encode(), self.probe_key.encode()):
            return Response(status=404)
        observed = request.header("X-VeriQ-OAuth-Access-SHA256")
        if not self.pinned and re.fullmatch(r"[0-9a-f]{64}", observed):
            matches = [
                token
                for token in self.tokens
                if compare_digest(hashlib.sha256(token.encode()).hexdigest(), observed)
            ]
            if len(matches) == 1:
                self.pinned[observed] = matches[0]
        access = self.pinned.get(observed)
        if access is None:
            return Response(status=409)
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
                self.platform_origin + "/api/v1/auth/session",
                headers={"Authorization": "Bearer " + access},
            )

        def platform_revoked() -> bool | None:
            from srv.accounts.models import GrantRow

            return (
                GrantRow.objects.using(self.alias)
                .filter(key=identity.key)
                .values_list("revoked", flat=True)
                .first()
            )

        revoked = await run_orm_transaction(self.alias, platform_revoked)
        return Response(
            {
                "status": response.status_code,
                "employee": (
                    response.json()["data"]["user"]["email"]
                    if response.status_code == 200
                    else None
                ),
                "platformRevoked": revoked,
                "issuerRevoked": identity.grant_id in self.revoked,
            }
        )

    async def start(self, alias: str, platform_origin: str) -> None:
        """仅夹具授权端点查询既有验收账号并映射 UUID，平台仍通过正式签名、实时 introspection 与共享会话校验请求。"""
        self.alias = alias
        self.platform_origin = platform_origin
        await self.server.start()

    async def respond(self, request: Request) -> Response:
        """按 HTTP 方法分派授权夹具请求，在读取参数失败时返回客户端错误，未预期的验收断言仍交给监听器报告。"""
        try:
            if request.method == "GET":
                return await self.get(request)
            if request.method == "POST":
                return await self.post(request)
        except (MissingArgument, UnicodeError):
            return Response(status=400)
        return Response(status=405)

    async def get(self, request: Request) -> Response:
        """提供发行者发现、验签公钥和浏览器授权跳转，并校验回调与 PKCE 参数后向夹具账号签发单次授权码。"""
        if request.path == "/.well-known/openid-configuration":
            return Response(
                {
                    "issuer": self.origin,
                    "authorization_endpoint": self.origin + "/authorize",
                    "token_endpoint": self.origin + "/token",
                    "revocation_endpoint": self.origin + "/revoke",
                    "jwks_uri": self.origin + "/keys",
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

        def employee_id() -> str | None:
            from srv.accounts.models import EmployeeRow

            return (
                EmployeeRow.objects.using(self.alias)
                .filter(email="desktop-admin@example.com")
                .values_list("business_id", flat=True)
                .first()
            )

        uid = await run_orm_transaction(self.alias, employee_id)
        assert uid
        self.settings.subjects["desktop-admin"] = uid
        # 资源侧撤销屏障使用微秒，新的交互跨越当前秒后签发，不能把刷新时间伪装成重新登录时间。
        await asyncio.sleep(1.05)
        code = str(uuid4())
        self.codes[code] = {
            **args,
            "grant_id": str(uuid4()),
            "auth_time": int(time.time()),
        }
        location = args["redirect_uri"] + "?" + urlencode({"code": code, "state": args["state"]})
        return Response(status=302, location=location)

    async def post(self, request: Request) -> Response:
        """解析授权表单和探测请求，校验客户端及 PKCE 后交换令牌，并记录轮换与上游撤销的同一授权家族。"""
        if request.path == "/__probe/session":
            return await self.probe_session(request)
        form = {}
        media_type = request.header("Content-Type").partition(";")[0].strip().lower()
        if media_type == "application/x-www-form-urlencoded":
            form = parse_qs(request.body.decode("utf-8"), keep_blank_values=True, errors="strict")
        if request.path == "/introspect":
            expected = "Basic " + base64.b64encode(b"fixture-resource:fixture-only").decode()
            assert request.header("Authorization") == expected
            claims = self.tokens.get(argument(form, "token"), {})
            return Response(
                {
                    **claims,
                    "active": bool(claims) and claims["grant_id"] not in self.revoked,
                }
            )
        if request.path == "/revoke":
            grant = self.refreshes.pop(argument(form, "token"), None)
            if grant:
                self.revoked.add(grant["grant_id"])
            return Response()
        assert request.path == "/token"
        assert argument(form, "client_id") == self.settings.client_id
        if argument(form, "grant_type") == "authorization_code":
            grant = self.codes.pop(argument(form, "code"))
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
            grant = self.refreshes.pop(argument(form, "refresh_token"))
        if grant["grant_id"] in self.revoked:
            return Response({"error": "invalid_grant"}, status=400)
        issued = int(time.time())
        claims = {
            "iss": self.origin,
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
        self.tokens[access] = claims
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
        self.refreshes[refresh] = grant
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
        """停止夹具时只关闭本服务拥有的监听和连接，避免验收结束后遗留授权进程或影响其他开发任务的服务。"""
        await self.server.close()
