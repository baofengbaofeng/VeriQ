"""当前员工可查看账户、修改口令和撤销自己的会话。列表摘要区分当前会话，设备信息缺失的旧记录仍可读取。"""

from typing import Any, cast
from sqlalchemy.engine import CursorResult
from sqlalchemy import and_, case, func
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy import delete, select
from ..db import UserSession, UserToken
from ..auth.session_client import session_client_metadata
from ..service import (
    Problem,
    admin_dto,
    audit,
    hash_password,
    invalidate,
    lock_installation,
    now,
    stamp,
    verify,
    revoke_session,
)
from .base import API
from ..pagination import Page


def _session_device_label(other_browser: str, other_system: str) -> ColumnElement[str]:
    """按界面语言拼接浏览器、分隔符和系统名称，搜索投影与界面设备名一致，两项均缺失的历史记录只展示一个占位符。"""
    # 两种语言均返回连接字符集中的展示文本，避免混用数据库枚举的 ASCII 校对规则与中文占位名称。
    browser = case(
        {
            "CHROME": "Chrome",
            "CHROMIUM": "Chromium",
            "EDGE": "Microsoft Edge",
            "FIREFOX": "Firefox",
            "SAFARI": "Safari",
            "OPERA": "Opera",
            "ELECTRON": "Electron",
            "OTHER": other_browser,
        },
        value=UserSession.browser,
        else_="—",
    )
    system = case(
        {
            "WINDOWS": "Windows",
            "MACOS": "macOS",
            "LINUX": "Linux",
            "IOS": "iOS",
            "ANDROID": "Android",
            "CHROMEOS": "ChromeOS",
            "OTHER": other_system,
        },
        value=UserSession.operating_system,
        else_="—",
    )
    browser = case(
        (
            UserSession.browser_version.is_not(None),
            func.concat(browser, " ", UserSession.browser_version),
        ),
        else_=browser,
    )
    system = case(
        (
            UserSession.operating_system_version.is_not(None),
            func.concat(system, " ", UserSession.operating_system_version),
        ),
        else_=system,
    )
    return case(
        (and_(UserSession.browser.is_(None), UserSession.operating_system.is_(None)), "—"),
        else_=func.concat(browser, " / ", system),
    )


def _session_summary(session: UserSession, current_id: str) -> dict[str, Any]:
    """投影当前账户能看到的会话摘要，历史缺失字段保持省略，令牌摘要和其他数据库字段无法从此列表取得。"""
    summary = {
        "id": session.id,
        "createdAt": stamp(session.created_at),
        "expiresAt": stamp(session.expires_at),
        "current": session.id == current_id,
    }
    if session.browser is not None:
        summary["browser"] = session.browser
    if session.operating_system is not None:
        summary["operatingSystem"] = session.operating_system
    if session.browser_version is not None:
        summary["browserVersion"] = session.browser_version
    if session.operating_system_version is not None:
        summary["operatingSystemVersion"] = session.operating_system_version
    if session.last_active_at is not None:
        summary["lastActiveAt"] = stamp(session.last_active_at)
    return summary


class AccountAPI(API):
    """当前登录账户自助接口：查询档案与会话列表，以及改密、吊销本账户会话；所有操作仅作用于当前 Cookie
    会话对应用户自身。
    AccountAPI 实现于 apps/srv/src/veriq_server/handlers/account.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    async def get(self, user_id: str | None = None) -> None:
        """读取当前员工账号档案或本人有效会话，列表在已认证范围内按创建时间和唯一标识稳定排序后计数取页。
        get 实现于 apps/srv/src/veriq_server/handlers/account.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        # 独立写事务仅补充当前已授权会话缺失的展示版本，不改变分页快照、活动时间或已有登录分类。
        if self.action == "sessions":
            async with self.db.sessions.begin() as metadata_session:
                _, current = await self.identity(metadata_session)
                metadata = session_client_metadata(self.request.headers)
                for family, version in (
                    ("browser", "browser_version"),
                    ("operating_system", "operating_system_version"),
                ):
                    saved = getattr(current, version)
                    reported = metadata.get(version)
                    if (
                        getattr(current, family) == metadata.get(family)
                        and reported
                        and (saved is None or reported.startswith(saved + "."))
                    ):
                        setattr(current, version, reported)
        async with self.db.page_sessions() as s:
            if self.action == "account":
                user, _ = await self.identity(s)
                self.respond(admin_dto(user))
            elif self.action == "sessions":
                user, current = await self.identity(s)
                page = Page.read(self)
                statement = select(UserSession).where(
                    UserSession.user_id == user.id, UserSession.expires_at > now()
                )
                times = [
                    func.date_format(func.convert_tz(column, "+00:00", "+08:00"), fmt)
                    for column in (
                        UserSession.created_at,
                        UserSession.expires_at,
                        UserSession.last_active_at,
                    )
                    for fmt in ("%Y/%c/%e %H:%i:%s", "%c/%e/%y, %l:%i:%s %p", "%Y-%m-%d %H:%i:%s")
                ]
                rows, total = await page.rows(
                    s,
                    statement.order_by(UserSession.created_at, UserSession.id),
                    _session_device_label("Other browser", "Other operating system"),
                    _session_device_label("其他浏览器", "其他操作系统"),
                    case((UserSession.last_active_at.is_(None), "—")),
                    case(
                        (UserSession.id == current.id, "当前会话 This session"),
                        else_="其他会话 Other session",
                    ),
                    *times,
                )
                self.respond(
                    page.result([_session_summary(item, current.id) for (item,) in rows], total)
                )
            else:
                raise Problem(404, "NOT_FOUND", "API endpoint not found")

    async def delete(self, session_id: str | None = None) -> None:
        """仅删除当前账户的其他未到期会话，作用域判断与删除同时执行，审计记录和撤销共享同一个提交边界。"""
        if self.action != "revoke-session" or not session_id:
            raise Problem(404, "NOT_FOUND", "API endpoint not found")
        session_id = session_id.lower()
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, current = await self.identity(s)
            if session_id == current.id:
                raise Problem(
                    409,
                    "CANNOT_REVOKE_CURRENT_SESSION",
                    "Cannot revoke the current session separately",
                )
            # 别的账户、过期记录和已经撤销的标识同样查不到，避免通过返回值探测任何外部账户的会话状态。
            deleted = await s.execute(
                delete(UserSession).where(
                    UserSession.id == session_id,
                    UserSession.user_id == user.id,
                    UserSession.expires_at > now(),
                )
            )
            if cast(CursorResult[Any], deleted).rowcount != 1:
                raise Problem(404, "SESSION_NOT_FOUND", "Active session not found")
            await revoke_session(s, session_id)
            audit(s, "session.revoked", user.id, session_id)
        self.respond({})

    async def post(self, user_id: str | None = None) -> None:
        """POST 处理 password 改密与 revoke-own 吊销；改密前校验当前口令并清空重置令牌；写操作在安装锁内执行，
        保证与管理员吊销互斥。
        post 实现于 apps/srv/src/veriq_server/handlers/account.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        async with self.db.sessions.begin() as s:
            if self.action == "password":
                data = self.body("ChangePasswordRequest")
                await lock_installation(s)
                user, _ = await self.identity(s)
                if not await verify(user.password_hash, data["currentPassword"]):
                    raise Problem(400, "INVALID_PASSWORD", "Current password is incorrect")
                user.password_hash = await hash_password(data["newPassword"])
                # 新口令写入后撤销全部会话并删除重置令牌，防止旧登录态继续访问，或此前签发的重置链接再次修改口令。
                await invalidate(s, user.id)
                await s.execute(delete(UserToken).where(UserToken.user_id == user.id))
                audit(s, "password.changed", user.id, user.id)
            elif self.action == "revoke-own":
                self.body("Empty")
                await lock_installation(s)
                user, _ = await self.identity(s)
                await invalidate(s, user.id)
                audit(s, "sessions.revoked", user.id, user.id)
            else:
                raise Problem(404, "NOT_FOUND", "API endpoint not found")
        # 事务提交成功才清除浏览器 Cookie；回滚或提交失败须保留原 Cookie，不能让失败请求表现为成功注销。
        self.clear_cookie(
            "veriq_session",
            path="/",
            samesite="Strict",
            secure=self.config.environment == "production",
        )
        self.respond({})
