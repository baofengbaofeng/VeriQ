"""Pass an authenticated subject or trusted background operation into the write audit of the current transaction."""

import re
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Literal
from uuid import UUID

UNATTRIBUTED = "SYSTEM:UNATTRIBUTED"
_SYSTEM_OPERATION = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,56}")
_UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_scope: ContextVar[tuple[str, bool]] = ContextVar(
    "veriq_audit_scope", default=(UNATTRIBUTED, False)
)
_authorized_workspaces: ContextVar[frozenset[str]] = ContextVar(
    "veriq_audit_authorized_workspaces", default=frozenset()
)


def audit_actor() -> str:
    """Obtain the transactional audit subject of the current task.

    Returning an explicit fallback when there is no trusted identity.
    """
    actor, _ = _scope.get()
    return actor


def _validated_actor(actor: str) -> str:
    kind, _, value = actor.partition(":")
    if kind == "SYSTEM" and _SYSTEM_OPERATION.fullmatch(value):
        return actor
    if kind in {"USER", "SERVICE", "RUNTIME"} and _UUID.fullmatch(value):
        principal = UUID(value)
        if principal.int:
            return f"{kind}:{principal}"
    raise ValueError("Invalid audit actor")


@contextmanager
def use_audit_actor(actor: str) -> Iterator[None]:
    """Bind the subject for a trusted caller and restore the original scope on exit."""
    token = _scope.set((_validated_actor(actor), False))
    try:
        yield
    finally:
        _scope.reset(token)


@contextmanager
def audit_request() -> Iterator[None]:
    """Open an independent scope before authentication.

    The authentication result within the same task can be attributed until transaction commit.
    """
    token = _scope.set((UNATTRIBUTED, True))
    workspaces = _authorized_workspaces.set(frozenset())
    try:
        yield
    finally:
        _authorized_workspaces.reset(workspaces)
        _scope.reset(token)


def bind_authenticated_actor(kind: Literal["USER", "SERVICE", "RUNTIME"], identifier: str) -> None:
    """Accept the verified database subject within the request scope; when old data cannot be attributed.

    Keep the original authentication result.
    """
    _, bindable = _scope.get()
    if bindable:
        try:
            actor = _validated_actor(f"{kind}:{identifier}")
        except ValueError:
            actor = UNATTRIBUTED
        _scope.set((actor, True))


def bind_audit_workspace(workspace_id: str) -> None:
    """Register the workspace after the authorization flow confirms the scope.

    Preventing a self-reported request scope from polluting other tenants' audits.
    """
    actor, bindable = _scope.get()
    if bindable and actor != UNATTRIBUTED and _UUID.fullmatch(workspace_id):
        _authorized_workspaces.set(_authorized_workspaces.get() | {workspace_id.lower()})


def authorized_audit_workspace(requested: str) -> str | None:
    """Return only the same workspace confirmed for this request."""
    workspace_id = requested.lower()
    return workspace_id if workspace_id in _authorized_workspaces.get() else None


def single_authorized_audit_workspace() -> str | None:
    """Attribute the request audit from the single authorization scope already verified by the server."""
    workspaces = _authorized_workspaces.get()
    return next(iter(workspaces)) if len(workspaces) == 1 else None
