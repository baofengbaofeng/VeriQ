"""提供安装初始化、员工登录、会话探测和口令重置。客户端可单独读取原生 OAuth 配置，重置请求经投递调度器处理。"""

import secrets
from datetime import datetime, timedelta
from uuid import uuid4
from sqlalchemy import delete, func, select
from ..audit_context import bind_authenticated_actor, use_audit_actor
from ..auth.session_client import session_client_metadata
from ..db import Installation, User, UserSession, UserToken
from ..service import (
    Problem,
    audit,
    digest,
    dummy_hash,
    hash_password,
    initialize,
    invalidate,
    lock_installation,
    now,
    stamp,
    user_dto,
    verify,
    revoke_session,
)
from .base import API
from ..delivery import ResetDispatcher
from typing import cast


class AuthAPI(API):
    """安装引导与会话认证入口：setup、login、reset、logout 以及当前会话探测；登录成功后设置 HttpOnly Strict Cookie，
    生产强制 Secure。
    AuthAPI 实现于 apps/srv/src/veriq_server/handlers/auth.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    async def get(self, user_id: str | None = None) -> None:
        """GET 返回安装初始化态与 CSRF，或已登录会话用户摘要与过期时间；setup 无需登录即可读取 initialized 与
        csrfToken。
        get 实现于 apps/srv/src/veriq_server/handlers/auth.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        if self.action == "oauth-config":
            if self.config.employee_oauth is None:
                raise Problem(503, "OAUTH_NOT_CONFIGURED", "Employee OAuth is not configured")
            self.respond(self.config.employee_oauth.public())
            return
        async with self.db.sessions() as s:
            if self.action == "setup":
                installation = await s.get(Installation, 1)
                self.respond(
                    {
                        "initialized": bool(installation and installation.initialized),
                        "csrfToken": "" if self._oauth_identity else self.xsrf_token.decode(),
                    }
                )
            elif self.action == "session":
                user, session = await self.identity(s)
                self.respond(
                    {
                        "user": user_dto(user),
                        "csrfToken": (
                            "not-applicable" if self._oauth_identity else self.xsrf_token.decode()
                        ),
                        "expiresAt": stamp(session.expires_at),
                    }
                )
            else:
                raise Problem(404, "NOT_FOUND", "API endpoint not found")

    async def post(self, user_id: str | None = None) -> None:
        """POST 分发首次 setup、登录发 Cookie、重置申请/确认与登出清 Cookie；重置确认、登录和注销均在安装锁下串行，
        避免并发口令竞态。
        post 实现于 apps/srv/src/veriq_server/handlers/auth.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        if self.action == "setup":
            with use_audit_actor("SYSTEM:INSTALLATION_SETUP"):
                self.respond(user_dto(await initialize(self.db, self.body("SetupRequest"))), 201)
            return
        async with self.db.sessions.begin() as s:
            if self.action == "login":
                await lock_installation(s)
                data = self.body("LoginRequest")
                user = (
                    await s.execute(select(User).where(User.email == data["email"].lower()))
                ).scalar_one_or_none()
                # 无论账户是否存在都走 verify，配合 dummy_hash 压平时序侧信道。
                valid = await verify(user.password_hash if user else dummy_hash, data["password"])
                if not valid or not user or user.disabled:
                    raise Problem(401, "INVALID_CREDENTIALS", "Email or password is incorrect")
                bind_authenticated_actor("USER", user.id)
                token = secrets.token_urlsafe(32)
                created = now()
                expiry = created + timedelta(hours=self.config.session_hours)
                client_metadata = session_client_metadata(self.request.headers)
                old = self.get_cookie("veriq_session")
                if old:
                    await s.execute(
                        delete(UserSession).where(UserSession.token_hash == digest(old))
                    )
                s.add(
                    UserSession(
                        id=str(uuid4()),
                        user_id=user.id,
                        token_hash=digest(token),
                        created_at=created,
                        expires_at=expiry,
                        **client_metadata,
                        last_active_at=created,
                    )
                )
                audit(s, "session.created", user.id, user.id)
                await s.commit()
                self.set_cookie(
                    "veriq_session",
                    token,
                    httponly=True,
                    secure=self.config.environment == "production",
                    samesite="Strict",
                    expires=expiry,
                    path="/",
                )
                self.respond(
                    {
                        "user": user_dto(user),
                        "csrfToken": (
                            "not-applicable" if self._oauth_identity else self.xsrf_token.decode()
                        ),
                        "expiresAt": stamp(expiry),
                    }
                )
            elif self.action == "reset-request":
                data = self.body("EmailRequest")
                # 重置请求统一提交到投递器后返回相同正文，不根据邮箱注册状态改变响应，避免请求接口泄露账户是否存在。
                dispatcher = cast(ResetDispatcher, self.application.settings["reset_dispatcher"])
                dispatcher.submit(data["email"], source=self.request.remote_ip)
                self.respond({})
            elif self.action == "reset-confirm":
                data = self.body("ResetPasswordRequest")
                await lock_installation(s)
                reset_token = (
                    await s.execute(
                        select(UserToken)
                        .where(UserToken.token_hash == digest(data["token"]))
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                clock = cast(
                    datetime, (await s.execute(select(func.utc_timestamp(6)))).scalar_one()
                )
                if not reset_token or reset_token.consumed or reset_token.expires_at <= clock:
                    raise Problem(400, "INVALID_RESET_TOKEN", "Reset link is invalid or expired")
                user = await s.get(User, reset_token.user_id)
                if not user or user.disabled:
                    raise Problem(400, "INVALID_RESET_TOKEN", "Reset link is invalid or expired")
                bind_authenticated_actor("USER", user.id)
                user.password_hash = await hash_password(data["newPassword"])
                reset_token.consumed = True
                await invalidate(s, user.id)
                audit(s, "password.reset", None, user.id)
                self.respond({})
            elif self.action == "logout":
                self.body("Empty")
                # 注销先取得收件箱读取共用的安装锁，保证排队中的授权查询在注销提交后重新验证当前会话。
                await lock_installation(s)
                user, session = await self.identity(s)
                await revoke_session(s, session.id)
                audit(s, "session.logout", user.id, user.id)
                self.clear_cookie(
                    "veriq_session",
                    path="/",
                    samesite="Strict",
                    secure=self.config.environment == "production",
                )
                self.respond({})
            else:
                raise Problem(404, "NOT_FOUND", "API endpoint not found")
