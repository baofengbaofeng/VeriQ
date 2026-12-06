"""Create and update resource drafts in the same workspace write transaction.

Business audit and revision source are stored with the current employee ID.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import NAMESPACE_URL, uuid4, uuid5

from srv.core.clock import now
from srv.core.problem import Problem
from srv.resources.services.resource import check_draft_document, document_hash
from srv.resources.services.resource_queries import get_workspace_draft

if TYPE_CHECKING:
    from django.db.models import QuerySet
    from srv.config.settings import Settings
    from srv.resources.models import ResourceDraftRow, ResourceRow


def _creation_replay(
    rows: QuerySet[ResourceRow], workspace_id: str, user_id: str, data: dict[str, Any]
) -> tuple[str, str, ResourceRow | None]:
    request_hash = ""
    if client_id := data.get("clientDraftId"):
        identifier = str(
            uuid5(NAMESPACE_URL, f"veriq:draft:{workspace_id}:{user_id}:{client_id.lower()}")
        )
        request_hash = document_hash(
            {key: value for key, value in data.items() if key != "clientDraftId"}
        )
        replay = rows.filter(business_id=identifier).first()
        if replay is not None:
            matches = replay.creation_request_hash == request_hash
            if not matches and data["kind"] == "ASSERTION" and replay.kind == data["kind"]:
                previous = {
                    **{key: value for key, value in data.items() if key != "clientDraftId"},
                    "kind": "ASSERTION_TEMPLATE",
                    "content": {**data["content"], "kind": "ASSERTION_TEMPLATE"},
                }
                matches = replay.creation_request_hash == document_hash(previous)
            if replay.workspace_id != workspace_id or not matches:
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Draft creation request changed")
            return identifier, request_hash, replay
    else:
        identifier = str(uuid4())
    return identifier, request_hash, None


def create_resource_draft(
    alias: str, user_id: str, workspace_id: str, data: dict[str, Any], config: Settings | None
) -> tuple[ResourceRow, ResourceDraftRow | None]:
    """Create the resource and first draft in the authorized workspace.

    An idempotent replay returns the original resource without registering another draft or business
    audit.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.domain_audit_orm import record_domain_audit

    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ResourceDraftRow, ResourceRow

    if not data["name"].strip():
        raise Problem(
            400, "INVALID_REQUEST", "Resource name must contain non-whitespace characters"
        )
    check_draft_document(workspace_id, user_id, data["kind"], data["content"], config)
    editor = "USER:" + user_id
    rows = ResourceRow.objects.using(alias)
    identifier, request_hash, replay = _creation_replay(rows, workspace_id, user_id, data)
    if replay is not None:
        return replay, None
    if rows.filter(workspace_id=workspace_id, kind=data["kind"], key=data["key"]).exists():
        raise Problem(
            409, "RESOURCE_KEY_EXISTS", "Resource key is retained, including archived resources"
        )
    resource = rows.create(
        business_id=identifier,
        workspace_id=workspace_id,
        kind=data["kind"],
        key=data["key"],
        name=data["name"],
        status="DRAFT",
        creation_request_hash=request_hash,
        has_creation_request_hash=bool(request_hash),
        latest_version_id="",
        has_latest_version_id=False,
        created_by=editor,
        updated_by=editor,
    )
    draft = ResourceDraftRow.objects.using(alias).create(
        workspace_id=workspace_id,
        resource_id=identifier,
        revision=1,
        document_json=data["content"],
        last_editor_user_id=user_id,
        updated_at=now(),
        created_by=editor,
        updated_by=editor,
    )
    record_domain_audit(
        alias, editor, "resource.created", identifier, actor_id=user_id, workspace_id=workspace_id
    )
    return resource, draft


# MCP and resource HTTP editing pass the authorized resource and the submitted revision and document.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def save_resource_draft(
    alias: str,
    user_id: str,
    resource: ResourceRow,
    expected_revision: int,
    content: dict[str, Any],
    config: Settings | None,
) -> ResourceDraftRow:
    """Check the active resource and observed revision in the authorized space.

    Advance the edit draft and write the associated employee audit in the same transaction.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.domain_audit_orm import record_domain_audit

    workspace_id, resource_id = resource.workspace_id, resource.business_id
    if resource.status == "ARCHIVED":
        raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
    editor = "USER:" + user_id
    check_draft_document(workspace_id, user_id, resource.kind, content, config)
    row = get_workspace_draft(alias, workspace_id, resource_id)
    if row.revision != expected_revision:
        raise Problem(409, "STALE_REVISION", "Draft revision changed; reload the draft")
    if row.revision >= 9007199254740991:
        raise Problem(409, "REVISION_LIMIT", "Draft revision limit reached")
    row.revision += 1
    row.document_json = content
    row.last_editor_user_id = user_id
    row.updated_at = now()
    row.updated_by = editor
    row.save(
        update_fields=[
            "revision",
            "document_json",
            "last_editor_user_id",
            "updated_at",
            "updated_by",
        ]
    )
    record_domain_audit(
        alias,
        editor,
        "resource.draft_updated",
        resource_id,
        actor_id=user_id,
        workspace_id=workspace_id,
    )
    return row


def update_resource_metadata(
    alias: str, user_id: str, resource: ResourceRow, name: str, archived: bool | None
) -> bool:
    """Update the authorized resource's name or archive state.

    Restoration preserves the publish pointer, and the current employee's audit is registered in
    this transaction.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.domain_audit_orm import record_domain_audit

    if not name.strip():
        raise Problem(
            400, "INVALID_REQUEST", "Resource name must contain non-whitespace characters"
        )
    previous = (resource.name, resource.status)
    resource.name = name
    if archived is not None:
        resource.status = (
            "ARCHIVED" if archived else ("PUBLISHED" if resource.has_latest_version_id else "DRAFT")
        )
    editor = "USER:" + user_id
    changed = previous != (resource.name, resource.status)
    if changed:
        resource.updated_by = editor
        resource.save(update_fields=["name", "status", "updated_by"])
    record_domain_audit(
        alias,
        editor,
        "resource.updated",
        resource.business_id,
        actor_id=user_id,
        workspace_id=resource.workspace_id,
    )
    return changed
