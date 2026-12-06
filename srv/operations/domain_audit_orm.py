"""Save transactional domain audit records in the current MySQL tables."""

from datetime import datetime
from uuid import uuid4

from srv.core.clock import now
from srv.operations.models import AuditRow


# Domain writers supply explicit attribution, scope, and optional replay data to the audit sink.
# pylint: disable-next=too-many-arguments
def record_domain_audit(
    alias: str,
    actor: str,
    action: str,
    target_id: str | None = None,
    *,
    actor_id: str | None = None,
    workspace_id: str | None = None,
    source_version_id: str | None = None,
    record_id: str | None = None,
    occurred_at: datetime | None = None,
) -> str:
    """Record the actual subject and verified scope in the caller's current business write transaction."""
    row = AuditRow.objects.using(alias).create(
        business_id=record_id or str(uuid4()),
        actor_id=actor_id or "",
        has_actor_id=actor_id is not None,
        workspace_id=workspace_id or "",
        has_workspace_id=workspace_id is not None,
        target_id=target_id or "",
        has_target_id=target_id is not None,
        source_version_id=source_version_id or "",
        has_source_version_id=source_version_id is not None,
        action=action,
        created_at=occurred_at or now(),
        created_by=actor,
        updated_by=actor,
    )
    return row.business_id
