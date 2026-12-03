"""异步发送密码重置邮件。投递失败时吊销令牌并记录审计，日志只保留投递状态及关联信息。"""

import asyncio
import smtplib
import ssl
from datetime import datetime, timedelta
from email.message import EmailMessage
from logging import ERROR
from time import monotonic
from typing import Protocol

from srv.config.settings import Settings
from srv.core.clock import stamp
from srv.core.log import log
from srv.core.outbound import outbound
from srv.core.token_digest import digest
from srv.operations.audit_context import audit_actor, use_audit_actor
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction

# 这些预算保护单个 API 进程；同邮箱的跨节点投递冷却由数据库令牌签发时间在安装锁内判定。
MAX_PENDING_RESETS = 32
RESET_SOURCE_LIMIT = 5
RESET_WINDOW_SECONDS = 60
MAX_RESET_SOURCES = 1024


class Delivery(Protocol):
    """调度器通过异步接口发送纯文本重置邮件，测试桩与 SMTP 实现使用同一种异常约定报告失败。"""

    async def send(self, recipient: str, subject: str, body: str) -> None:
        """向指定收件人投递主题与正文，失败通过异常通知调度器，使其能够吊销本次签发的重置令牌。"""
        ...


class SMTPDelivery:
    """基于 Settings 的 SMTP 实现：支持 SMTPS、STARTTLS 以及可选的用户名密码登录凭据。"""

    def __init__(self, config: Settings):
        """保存 Settings 引用，后续发送时读取主机、端口、安全模式与可选登录凭据。"""
        self.config = config

    async def send(self, recipient: str, subject: str, body: str) -> None:
        """组装 EmailMessage 后在线程池调用同步 SMTP 客户端，控制面事件循环继续处理其他请求。"""
        with outbound(
            "smtp", "mail.delivered", failure_event="mail.delivery_failed", method_name="send"
        ):
            message = EmailMessage()
            message["From"] = self.config.smtp_from
            message["To"] = recipient
            message["Subject"] = subject
            message.set_content(body)
            await asyncio.to_thread(self._send, message)

    def _send(self, message: EmailMessage) -> None:
        """按配置完成 SMTP 握手和认证，以服务器接受消息正文为成功界线，之后的会话关闭错误保留接受结果。"""
        host = self.config.smtp_host
        assert host is not None
        context = ssl.create_default_context()
        client: smtplib.SMTP
        if self.config.smtp_security == "tls":
            client = smtplib.SMTP_SSL(
                host, self.config.smtp_port, timeout=self.config.smtp_timeout, context=context
            )
        else:
            client = smtplib.SMTP(host, self.config.smtp_port, timeout=self.config.smtp_timeout)
        accepted = False
        try:
            with client:
                if self.config.smtp_security == "starttls":
                    client.starttls(context=context)
                if self.config.smtp_username and self.config.smtp_password:
                    client.login(
                        self.config.smtp_username.get_secret_value(),
                        self.config.smtp_password.get_secret_value(),
                    )
                client.send_message(message)
                accepted = True
        except OSError:
            if not accepted:
                raise


class ResetDispatcher:
    """异步调度密码重置：持安装锁查找用户、签发令牌并投递邮件，失败则删除对应令牌摘要。"""

    def __init__(self, config: Settings, delivery: Delivery | None):
        """保存安装配置及邮件投递器，并让服务关闭时等待已接收的任务。"""
        self.config, self.delivery = config, delivery
        self.pending: set[asyncio.Task[None]] = set()
        self._emails: set[str] = set()
        self._sources: dict[str, tuple[float, int]] = {}

    def submit(self, email: str, *, source: str | None = None) -> None:
        """在创建 Task 前限制来源、总积压及同邮箱在途任务；拒绝时静默合并，公开响应与账户存在性无关。"""
        if self.delivery is None:
            return
        if source is not None and not self._admit_source(source):
            return
        email_key = digest(email.lower())
        if len(self.pending) >= MAX_PENDING_RESETS or email_key in self._emails:
            return
        self._emails.add(email_key)
        with use_audit_actor("SYSTEM:PASSWORD_RESET_DELIVERY"):
            task = asyncio.create_task(self._run(email))
        self.pending.add(task)

        def completed(done: asyncio.Task[None]) -> None:
            """任务结束或取消均释放本进程任务名额及邮箱摘要，去重只覆盖在途任务，不保留邮箱正文或无限历史。"""
            self.pending.discard(done)
            self._emails.discard(email_key)

        task.add_done_callback(completed)

    def _admit_source(self, source: str) -> bool:
        """固定窗口只保存有界来源摘要；满表拒绝新来源，避免通过轮换来源驱逐尚有效的限流记录。"""
        clock = monotonic()
        self._sources = {
            key: value
            for key, value in self._sources.items()
            if clock - value[0] < RESET_WINDOW_SECONDS
        }
        key = digest(source)
        existing = self._sources.get(key)
        if existing is None:
            if len(self._sources) >= MAX_RESET_SOURCES:
                return False
            self._sources[key] = (clock, 1)
            return True
        started, count = existing
        if count >= RESET_SOURCE_LIMIT:
            return False
        self._sources[key] = (started, count + 1)
        return True

    def _prepare(self, alias: str, email: str) -> tuple[str, str, str, datetime, str] | None:
        """在安装锁内复核员工状态及冷却期，原子签发令牌和请求审计。"""
        from srv.accounts.employee_orm import issue_employee_reset
        from srv.accounts.models import EmployeeRow, ResetTokenRow
        from srv.operations.domain_audit_orm import record_domain_audit

        user = EmployeeRow.objects.using(alias).filter(email=email.lower(), disabled=False).first()
        if user is None:
            return None
        clock = database_utc(alias)
        if (
            ResetTokenRow.objects.using(alias)
            .filter(
                user_id=user.business_id,
                consumed=False,
                has_issued_at=True,
                issued_at__gt=clock - timedelta(seconds=RESET_WINDOW_SECONDS),
            )
            .exists()
        ):
            return None
        actor = audit_actor()
        token, expiry = issue_employee_reset(
            alias, user.business_id, actor, self.config.reset_minutes
        )
        event = record_domain_audit(alias, actor, "reset.requested", user.business_id)
        return user.email, user.business_id, token, expiry, event

    async def _run(self, email: str) -> None:
        """在数据库事务外发送邮件，失败时撤销本次令牌，成功后独立结算审计。"""
        from srv.accounts.models import ResetTokenRow
        from srv.operations.domain_audit_orm import record_domain_audit

        alias = orm_alias(self.config)
        try:
            prepared = await run_orm_transaction(
                alias, lambda: self._prepare(alias, email), lock_installation=True
            )
        except Exception:
            log("_undef", "mail.delivery_failed", level=ERROR)
            return
        if prepared is None:
            return
        recipient, user_id, token, expiry, request_audit_id = prepared
        url = self.config.public_url + "/reset/confirm#token=" + token
        assert self.delivery is not None
        try:
            await self.delivery.send(
                recipient,
                "Reset your VeriQ password",
                (
                    f"Use this one-time link to reset your VeriQ password:\n\n{url}\n\nThis link expires at "
                    f"{stamp(expiry)}. If you did not request it, ignore this email."
                ),
            )
        except Exception:
            # 邮件失败日志仅记录固定事件，不附异常文本、收件人或重置链接，避免投递适配器错误将口令重置材料写入运维日志。
            if not isinstance(self.delivery, SMTPDelivery):
                log("_undef", "mail.delivery_failed", level=ERROR)

            def revoke() -> None:
                """按摘要删除本次邮件对应的令牌。"""
                ResetTokenRow.objects.using(alias).filter(token_hash=digest(token)).delete()
                record_domain_audit(alias, audit_actor(), "reset.delivery_failed", user_id)

            try:
                await run_orm_transaction(alias, revoke)
            except Exception:
                log("_undef", "mail.revoke_failed", level=ERROR)
            return

        try:
            await run_orm_transaction(
                alias, lambda: record_domain_audit(alias, audit_actor(), "reset.delivered", user_id)
            )
        except Exception:
            log(
                "_undef",
                "mail.delivered_audit_failed",
                level=ERROR,
                requestAuditId=request_audit_id,
            )

    async def close(self) -> None:
        """控制面停机前等待已经发出的投递任务结束，使其仍能使用当前数据库完成失败审计和令牌吊销。"""
        if self.pending:
            await asyncio.gather(*list(self.pending))
