"""Bind employee audit writes to the verified request and the caller's transaction."""

from rest_framework.request import Request

from srv.accounts.employee_orm import record_employee_audit
from srv.transport.native_control import native_employee, native_state


def record_request_employee_audit(request: Request, action: str, target: str) -> None:
    """Record the target and verified employee in the current request transaction."""
    state = native_state(request)
    record_employee_audit(
        state.alias,
        action,
        editor=state.actor,
        employee_id=native_employee(request).business_id,
        target_id=target,
    )
