"""Verified employee OAuth credentials use current sessions and grant tombstones.

Business requests revalidate the result in an independent transaction.
"""

from datetime import UTC, datetime, timedelta

from django.db import connections, transaction
from django.db.models.functions import Now

from srv.accounts.auth.oauth import OAuthIdentity
from srv.accounts.employee_orm import create_employee_session
from srv.accounts.models import EmployeeRow, GrantRow, SessionRow
from srv.core.clock import now
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.operations.models import InstallationRow


def establish_native_oauth(alias: str, hours: int, identity: OAuthIdentity) -> str:
    """Serialize grant registration or restoration with the installation lock.

    Database time is used to recheck the current account revocation bound, grant tombstones, and
    session expiry.
    """
    invalid = Problem(401, "OAUTH_REAUTHENTICATION_REQUIRED", "New employee authorization required")
    try:
        with transaction.atomic(using=alias):
            installation = InstallationRow.objects.using(alias).filter(singleton_key=1)
            installation.select_for_update().get()
            clock: datetime = (
                installation.annotate(clock=Now()).values_list("clock", flat=True).get()
            )
            authenticated = datetime.fromtimestamp(identity.auth_time, UTC).replace(tzinfo=None)
            employee = (
                EmployeeRow.objects.using(alias)
                .filter(business_id=identity.user_id, disabled=False)
                .first()
            )
            if (
                employee is None
                or identity.expires_at <= clock
                or (
                    employee.has_oauth_revoked_before
                    and authenticated <= employee.oauth_revoked_before
                )
            ):
                raise invalid
            grants = GrantRow.objects.using(alias)
            existing = grants.filter(key=identity.key).first()
            if existing is not None:
                if (
                    existing.revoked
                    or existing.user_id != employee.business_id
                    or existing.authenticated_at != authenticated
                    or existing.expires_at <= clock
                    or not SessionRow.objects.using(alias)
                    .filter(business_id=existing.session_id)
                    .exists()
                ):
                    raise invalid
                return existing.session_id
            period = timedelta(hours=hours)
            expiry = min(clock + period, authenticated + period)
            if expiry <= clock:
                raise invalid
            editor = "USER:" + employee.business_id
            session = create_employee_session(
                alias,
                employee_id=employee.business_id,
                token_hash=digest("oauth:" + identity.key),
                created=clock,
                expires=expiry,
                editor=editor,
                metadata={"browser": "ELECTRON" if identity.client_id is None else "OTHER"},
            )
            grants.create(
                key=identity.key,
                user_id=employee.business_id,
                session_id=session.business_id,
                authenticated_at=authenticated,
                expires_at=expiry,
                revoked=False,
                created_by=editor,
                updated_by=editor,
            )
            return session.business_id
    finally:
        connections[alias].close()


def resolve_native_oauth(
    alias: str, identity: OAuthIdentity, session_id: str
) -> tuple[EmployeeRow, SessionRow]:
    """Recheck the current employee, valid session, and revocation boundary in the caller's transaction.

    The check uses the original grant fingerprint and never holds the transaction while waiting for
    an external identity source.
    """
    invalid = Problem(401, "AUTHENTICATION_REQUIRED", "Employee authorization has ended")
    if identity.expires_at <= now():
        raise invalid
    employee = (
        EmployeeRow.objects.using(alias)
        .filter(business_id=identity.user_id, disabled=False)
        .first()
    )
    grant = (
        GrantRow.objects.using(alias)
        .filter(key=identity.key, user_id=identity.user_id, session_id=session_id, revoked=False)
        .first()
    )
    session = (
        SessionRow.objects.using(alias)
        .filter(business_id=session_id, user_id=identity.user_id, expires_at__gt=Now())
        .first()
    )
    if (
        employee is None
        or grant is None
        or session is None
        or (
            employee.has_oauth_revoked_before
            and grant.authenticated_at <= employee.oauth_revoked_before
        )
    ):
        raise invalid
    return employee, session
