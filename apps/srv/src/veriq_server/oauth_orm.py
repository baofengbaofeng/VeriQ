"""已验证员工 OAuth 凭据使用现行会话与授权墓碑，业务请求在独立事务中重新验证结果。"""

from datetime import UTC, datetime, timedelta

from django.db import connections, transaction
from django.db.models.functions import Now

from .auth.oauth import OAuthIdentity
from .control_orm import EmployeeRow, GrantRow, InstallationRow, SessionRow
from .employee_orm import create_employee_session
from .service import Problem, digest


def establish_native_oauth(alias: str, hours: int, identity: OAuthIdentity) -> str:
    """把首次登记与撤销串行执行，拒绝过期授权及已保存的授权墓碑。"""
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
