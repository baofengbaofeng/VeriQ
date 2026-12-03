"""Register and consume the one-time secret in the current installation transaction, so CLI.

Web entries share the same installation state, administrator, and audit.
"""

from hmac import compare_digest
from typing import Any

from srv.accounts.employee_orm import create_employee, record_employee_audit
from srv.accounts.models import EmployeePasswordRow
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.operations.models import InstallationRow


def require_uninitialized(alias: str) -> InstallationRow:
    """Check initial installation state after the caller acquires the installation lock.

    A new setup secret may be issued only while no first administrator is registered.
    """
    installation = InstallationRow.objects.using(alias).get(singleton_key=1)
    if installation.initialized:
        raise Problem(409, "ALREADY_INITIALIZED", "Installation already initialized")
    return installation


def initialize_installation(alias: str, data: dict[str, Any], actor: str) -> EmployeePasswordRow:
    """Validate and consume the one-time secret in the same installation transaction, register the administrator.

    Installation state, and save the audit subject for this installation.
    """
    installation = require_uninitialized(alias)
    if not installation.has_setup_secret_hash or not compare_digest(
        installation.setup_secret_hash, digest(data["installationSecret"])
    ):
        raise Problem(403, "INVALID_INSTALLATION_SECRET", "Installation secret is invalid")
    employee = create_employee(
        alias,
        email=data["email"],
        name=data["displayName"],
        password=data["password"],
        editor=actor,
        system_admin=True,
    )
    InstallationRow.objects.using(alias).filter(pk=installation.pk).update(
        initialized=True,
        setup_secret_hash="",
        has_setup_secret_hash=False,
        updated_by=actor,
    )
    record_employee_audit(
        alias,
        "installation.initialized",
        editor=actor,
        employee_id=employee.business_id,
        target_id=employee.business_id,
    )
    return employee
