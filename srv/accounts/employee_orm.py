"""Shared employee projection, password, and session writes use the current MySQL tables.

Identity and domain audits are recorded in the caller's authentication transaction.
"""

from collections.abc import Mapping
from datetime import datetime, timedelta
from secrets import token_urlsafe
from typing import cast
from uuid import uuid4

from asgiref.sync import async_to_sync
from django.db.models import Q
from django.db.models.functions import Now

from srv.operations.domain_audit_orm import record_domain_audit
from srv.accounts.models import (
    EmployeePasswordRow,
    EmployeeRow,
    GrantRow,
    ResetTokenRow,
    SessionRow,
)
from srv.accounts.auth.passwords import hash_password
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.core.token_digest import digest


def employee_payload(employee: EmployeeRow | EmployeePasswordRow) -> dict[str, str | bool]:
    """Return the employee ID, email, display name, disabled state, and creation time.

    These public account profile fields are reused by authentication and the employee directory.
    """
    return {
        "id": employee.business_id,
        "email": employee.email,
        "displayName": employee.display_name,
        "disabled": employee.disabled,
        "createdAt": stamp(employee.created_at),
    }


# Account setup, invitations, and administration share this keyword-only employee creation contract.
def create_employee(  # pylint: disable=too-many-arguments
    alias: str, *, email: str, name: str, password: str, editor: str, system_admin: bool = False
) -> EmployeePasswordRow:
    """Generate a public business ID and Argon2 hash for a new employee.

    The lowercase email and audit subject are stored; this is usable for first administrator
    registration.
    """
    if not name.strip():
        raise Problem(400, "INVALID_REQUEST", "Display name must contain non-whitespace characters")
    return EmployeePasswordRow.objects.using(alias).create(
        business_id=str(uuid4()),
        email=email.lower(),
        display_name=name,
        password_hash=async_to_sync(hash_password)(password),
        disabled=False,
        system_admin=system_admin,
        created_at=now(),
        created_by=editor,
        updated_by=editor,
    )


# Authentication callers supply the verified token, employee and lifetime explicitly in the same transaction.
def create_employee_session(  # pylint: disable=too-many-arguments
    alias: str,
    *,
    employee_id: str,
    token_hash: str,
    created: datetime,
    expires: datetime,
    editor: str,
    metadata: Mapping[str, str],
) -> SessionRow:
    """Save the session digest and expiry for a verified employee.

    Bounded browser and system categories and their presence flags are recorded from device metadata.
    """
    columns: dict[str, object] = {}
    for key in ("browser", "browser_version", "operating_system", "operating_system_version"):
        columns[key] = metadata.get(key, "")
        columns["has_" + key] = key in metadata
    return SessionRow.objects.using(alias).create(
        business_id=str(uuid4()),
        user_id=employee_id,
        token_hash=token_hash,
        expires_at=expires,
        created_at=created,
        last_active_at=created,
        has_last_active_at=True,
        created_by=editor,
        updated_by=editor,
        **columns,
    )


def record_employee_audit(
    alias: str, action: str, *, editor: str, employee_id: str | None, target_id: str
) -> None:
    """Record the account operation, verified subject, and explicit target in the caller's transaction.

    This allows verified flows without an employee subject to record facts.
    """
    record_domain_audit(alias, editor, action, target_id, actor_id=employee_id)


def invalidate_employee_sessions(alias: str, employee_id: str, editor: str) -> None:
    """Invalidate old cookies, seen OAuth grants, and late historical OAuth grants under one lock."""
    EmployeeRow.objects.using(alias).filter(business_id=employee_id).update(
        oauth_revoked_before=Now(), has_oauth_revoked_before=True, updated_by=editor
    )
    GrantRow.objects.using(alias).filter(user_id=employee_id).update(
        revoked=True, updated_by=editor
    )
    SessionRow.objects.using(alias).filter(user_id=employee_id).delete()


def revoke_employee_session(alias: str, session_id: str, editor: str) -> None:
    """Revoke OAuth grants bound to the given session and remove the current session row.

    Both writes share the caller's database transaction.
    """
    GrantRow.objects.using(alias).filter(session_id=session_id).update(
        revoked=True, updated_by=editor
    )
    SessionRow.objects.using(alias).filter(business_id=session_id).delete()


def write_employee_session_activity(
    alias: str, session_id: str, observed: datetime, interval: timedelta, editor: str
) -> None:
    """Update only the original session that is still valid and needs activity refresh.

    The update compares the observed value inside the database.
    """
    (
        SessionRow.objects.using(alias)
        .filter(business_id=session_id, expires_at__gt=Now())
        .filter(Q(has_last_active_at=False) | Q(last_active_at__lte=observed - interval))
        .update(last_active_at=observed, has_last_active_at=True, updated_by=editor)
    )


def issue_employee_reset(
    alias: str, user_id: str, editor: str, minutes: int
) -> tuple[str, datetime]:
    """Inside the installation lock, issue a new reset token using MySQL's current time.

    The digest is stored and the same employee's old links are revoked.
    """
    tokens = ResetTokenRow.objects.using(alias)
    tokens.filter(user_id=user_id).delete()
    token = token_urlsafe(32)
    issued = cast(
        datetime,
        EmployeeRow.objects.using(alias)
        .annotate(issued=Now())
        .values_list("issued", flat=True)
        .get(business_id=user_id),
    )
    expiry = issued + timedelta(minutes=minutes)
    tokens.create(
        business_id=str(uuid4()),
        user_id=user_id,
        token_hash=digest(token),
        issued_at=issued,
        has_issued_at=True,
        expires_at=expiry,
        consumed=False,
        created_by=editor,
        updated_by=editor,
    )
    return token, expiry
