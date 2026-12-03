"""Verify the employee and workspace ownership of completed form turns in a Django write transaction.

The actual business operation receipt is then recorded.
"""

from uuid import uuid4

from srv.agent.models import AgentTurnRow, FormReceiptRow
from srv.core.clock import now
from srv.core.contracts import validate_schema
from srv.core.problem import Problem


def record_form_receipt(
    alias: str,
    actor: str,
    employee_id: str,
    origin: str | None,
    workspace_id: str,
    action: str,
    target_id: str,
    *,
    capability: str,
    revision: int | None = None,
) -> None:
    """Lock the original employee's completed private turn in the caller's transaction.

    After the form capability matches, the target ID and optional revision are written.
    """
    if origin is None:
        return
    missing = Problem(404, "AGENT_FORM_NOT_FOUND", "Workspace form not found")
    if validate_schema("Id", origin):
        raise missing
    source = (
        AgentTurnRow.objects.using(alias)
        .select_for_update()
        .filter(
            business_id=origin.lower(),
            status="COMPLETED",
            workspace_capability=capability,
            session__workspace_id=workspace_id,
            session__user_id=employee_id,
            session__archived=False,
        )
        .first()
    )
    if source is None:
        raise missing
    FormReceiptRow.objects.using(alias).create(
        business_id=str(uuid4()),
        turn_id=source.business_id,
        action=action,
        target_id=target_id,
        revision=revision or 0,
        has_revision=revision is not None,
        created_at=now(),
        created_by=actor,
        updated_by=actor,
    )
