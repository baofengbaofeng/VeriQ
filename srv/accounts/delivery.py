"""Send password reset emails asynchronously.

On delivery failure the token is revoked and an audit is recorded; logs keep only delivery status and
correlation information.
"""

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

# These budgets protect a single API process; the cross-node delivery cooldown for the same email is
# determined inside the installation lock from database token issuance times.
MAX_PENDING_RESETS = 32
RESET_SOURCE_LIMIT = 5
RESET_WINDOW_SECONDS = 60
MAX_RESET_SOURCES = 1024


# The public mail adapter contract has a single delivery operation.
class Delivery(Protocol):  # pylint: disable=too-few-public-methods
    """The dispatcher sends plain-text reset emails through an asynchronous interface.

    Test doubles and the SMTP implementation use the same exception convention to report failures.
    """

    async def send(self, recipient: str, subject: str, body: str) -> None:
        """Deliver the subject and body to the given recipient.

        Failures notify the dispatcher through an exception so it can revoke the reset token issued
        for this attempt.
        """
        ...


# The delivery adapter exposes only the asynchronous send operation.
class SMTPDelivery:  # pylint: disable=too-few-public-methods
    """Settings-based SMTP implementation of the asynchronous delivery protocol.

    It supports SMTPS, STARTTLS, and optional username/password login credentials.
    """

    def __init__(self, config: Settings):
        """Store the Settings reference used for later SMTP sends.

        Host, port, security mode, and optional login credentials are read when sending later.
        """
        self.config = config

    async def send(self, recipient: str, subject: str, body: str) -> None:
        """Assemble an EmailMessage, then call the synchronous SMTP client in a thread pool.

        The control-plane event loop keeps handling other requests.
        """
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
        """Complete the SMTP handshake and authentication per configuration.

        The server's acceptance of the message body is the success boundary; later session-close
        errors preserve the accepted result.
        """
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
    """Schedule password resets asynchronously.

    Hold the installation lock to find the user, issue the token, and deliver the email; on failure
    the corresponding token digest is deleted.
    """

    def __init__(self, config: Settings, delivery: Delivery | None):
        """Store the installation config and email delivery adapter.

        Service shutdown waits for tasks that were already accepted.
        """
        self.config, self.delivery = config, delivery
        self.pending: set[asyncio.Task[None]] = set()
        self._emails: set[str] = set()
        self._sources: dict[str, tuple[float, int]] = {}

    def submit(self, email: str, *, source: str | None = None) -> None:
        """Before creating a Task, limit sources, total backlog, and in-flight tasks for the same email.

        Rejections are silently coalesced, and the public response is independent of account
        existence.
        """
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
            """Task completion or cancellation releases this process's task slot and email digest.

            Deduplication only covers in-flight tasks and retains neither email content nor unbounded
            history.
            """
            self.pending.discard(done)
            self._emails.discard(email_key)

        task.add_done_callback(completed)

    def _admit_source(self, source: str) -> bool:
        """The fixed window stores only bounded source digests.

        A full table rejects new sources so rotating sources cannot evict still-valid rate-limit
        records.
        """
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
        """Inside the installation lock, recheck employee state and the cooldown period.

        The token and request audit are then issued atomically.
        """
        # The ASGI assembly imports delivery before Django registers the installation models.
        # pylint: disable=import-outside-toplevel
        from srv.accounts.employee_orm import issue_employee_reset
        from srv.accounts.models import EmployeeRow, ResetTokenRow
        from srv.operations.domain_audit_orm import record_domain_audit

        # Keep the lazy import exception local to the transaction dependencies.
        # pylint: enable=import-outside-toplevel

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
        """Send the email outside the database transaction.

        On failure this attempt's token is revoked; on success the audit is settled independently.
        """
        # Model-backed settlement functions load only after the ASGI application starts.
        # pylint: disable=import-outside-toplevel
        from srv.accounts.models import ResetTokenRow
        from srv.operations.domain_audit_orm import record_domain_audit

        # Keep the lazy import exception local to the transaction dependencies.
        # pylint: enable=import-outside-toplevel

        # Each failure boundary logs a fixed result: adapter and transaction errors can contain the reset token.
        alias = orm_alias(self.config)
        try:
            prepared = await run_orm_transaction(
                alias, lambda: self._prepare(alias, email), lock_installation=True
            )
        # Preparation failures must not disclose account existence or reset material.
        except Exception:  # pylint: disable=broad-exception-caught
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
        # A failed delivery must also invalidate the token created for this request.
        except Exception:  # pylint: disable=broad-exception-caught
            # Mail failure logs record only fixed events, without exception text, recipients, or
            # reset links, so delivery-adapter errors cannot write password reset material into ops
            # logs.
            if not isinstance(self.delivery, SMTPDelivery):
                log("_undef", "mail.delivery_failed", level=ERROR)

            def revoke() -> None:
                """Delete the token for this email by digest."""
                ResetTokenRow.objects.using(alias).filter(token_hash=digest(token)).delete()
                record_domain_audit(alias, audit_actor(), "reset.delivery_failed", user_id)

            try:
                await run_orm_transaction(alias, revoke)
            # Report revocation failure without logging the token or the database exception.
            except Exception:  # pylint: disable=broad-exception-caught
                log("_undef", "mail.revoke_failed", level=ERROR)
            return

        try:
            await run_orm_transaction(
                alias, lambda: record_domain_audit(alias, audit_actor(), "reset.delivered", user_id)
            )
        # A failed audit write after delivery cannot safely trigger another email.
        except Exception:  # pylint: disable=broad-exception-caught
            log(
                "_undef",
                "mail.delivered_audit_failed",
                level=ERROR,
                requestAuditId=request_audit_id,
            )

    async def close(self) -> None:
        """Before control-plane shutdown, wait for already-issued delivery tasks.

        They can still use the current database to finish failure audits and token revocation.
        """
        if self.pending:
            await asyncio.gather(*list(self.pending))
