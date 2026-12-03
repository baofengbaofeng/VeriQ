"""以同一工作区写事务创建和更新资源草稿，用当前员工标识保存业务审计及修订来源。"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import NAMESPACE_URL, uuid4, uuid5

from srv.core.clock import now
from srv.core.problem import Problem
from srv.resources.services.resource import check_draft_document, document_hash
from srv.resources.services.resource_queries import get_workspace_draft

if TYPE_CHECKING:
    from srv.config.settings import Settings
    from srv.resources.models import ResourceDraftRow, ResourceRow


def create_resource_draft(
    alias: str, user_id: str, workspace_id: str, data: dict[str, Any], config: Settings | None
) -> tuple[ResourceRow, ResourceDraftRow | None]:
    """在已授权工作区创建资源及首版草稿，幂等重放返回原资源且不再登记草稿或业务审计。"""
    from srv.operations.domain_audit_orm import record_domain_audit
    from srv.resources.models import ResourceDraftRow, ResourceRow

    kind = data["kind"]
    content = data["content"]
    check_draft_document(workspace_id, user_id, kind, content, config)
    editor = "USER:" + user_id
    rows = ResourceRow.objects.using(alias)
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
            if replay.workspace_id != workspace_id or replay.creation_request_hash != request_hash:
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Draft creation request changed")
            return replay, None
    else:
        identifier = str(uuid4())
    if rows.filter(workspace_id=workspace_id, kind=kind, key=data["key"]).exists():
        raise Problem(
            409, "RESOURCE_KEY_EXISTS", "Resource key is retained, including archived resources"
        )
    resource = rows.create(
        business_id=identifier,
        workspace_id=workspace_id,
        kind=kind,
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
        document_json=content,
        last_editor_user_id=user_id,
        updated_at=now(),
        created_by=editor,
        updated_by=editor,
    )
    record_domain_audit(
        alias, editor, "resource.created", identifier, actor_id=user_id, workspace_id=workspace_id
    )
    return resource, draft


def save_resource_draft(
    alias: str,
    user_id: str,
    resource: ResourceRow,
    expected_revision: int,
    content: dict[str, Any],
    config: Settings | None,
) -> ResourceDraftRow:
    """在已授权空间核对活动资源及观察修订，推进编辑草稿并将关联员工审计写入同一事务。"""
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
    """更新已授权资源的名称或归档状态，恢复时保留发布指针并在本事务登记当前员工的审计。"""
    from srv.operations.domain_audit_orm import record_domain_audit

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
