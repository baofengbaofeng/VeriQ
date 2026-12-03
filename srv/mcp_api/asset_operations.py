"""通过现有资源服务生成资产审批预览和执行变更，应用前复核冻结草稿修订、资源状态或发布回执。"""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING
from urllib.parse import quote, urlencode


from srv.accounts.auth.authorization import Permission
from srv.agent.services.agent_resource_drafts import (
    draft_content_is_model_safe,
)
from srv.agent.services.resource_proposal import CONFIGURABLE_KINDS, MAX_RESOURCE_PROPOSAL_BYTES
from srv.config.settings import Settings
from srv.core.contracts import _schema, canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.mcp_api.operations import (
    ApprovalAccess,
    ApprovalPreview,
    OrmApprovalCall,
    JsonObject,
    StaleApproval,
)
from srv.resources.services.resource import (
    require_draft_revision,
    SnapshotTarget,
    asset_references,
    check_document,
    document_hash,
)

from srv.resources.services.resource_queries import (
    get_workspace_draft,
    get_workspace_resource,
    workspace_resources,
)
from srv.resources.services.draft_commands_orm import (
    create_resource_draft,
    save_resource_draft,
    update_resource_metadata,
)
from srv.resources.services.validation_queries_orm import (
    get_validation_receipt,
    get_workspace_job,
    job_details,
)

if TYPE_CHECKING:
    from srv.persistence.db import Database
    from srv.workspaces.models import WorkspaceRow

_RESOURCE_PATHS = {
    "ELEMENT_CATALOG": "element-catalogs",
    "DATASET": "datasets",
    "FIXTURE": "fixtures",
    "ASSERTION_TEMPLATE": "assertion",
    "ENVIRONMENT": "environments",
    "FLOW": "flows",
    "CASE": "cases",
    "SUITE": "suites",
}


def resource_editor_url(
    settings: Settings, workspace_id: str, kind: str, resource_id: str | None = None
) -> str:
    """根据当前部署的公开地址、资源类型和工作区生成网页编辑入口，指定资源时把业务编号编码到路径。"""
    path = _RESOURCE_PATHS[kind]
    suffix = "/" + quote(resource_id, safe="") if resource_id else ""
    query = urlencode({"workspaceId": workspace_id})
    return f"{settings.public_url}/resources/{path}{suffix}?{query}"


def asset_change_access(args: JsonObject) -> ApprovalAccess:
    """根据冻结变更声明编辑权限，创建请求使用给定资源类型，已有资源由审批端从目标编号恢复类型。"""
    change = args["change"]
    kind = change.get("kind")
    return ApprovalAccess(
        permission=Permission.EDIT,
        resource_id=change["resourceId"] if kind is None else None,
        kind=kind,
    )


def asset_publication_access(args: JsonObject) -> ApprovalAccess:
    """为资源发布审批要求工作区发布权及目标仍为活动资源，资源类型可进一步限定具体领域权限。"""
    return ApprovalAccess(
        permission=Permission.PUBLISH, resource_id=args["resourceId"], active_resource=True
    )


def authorize_asset_change(call: OrmApprovalCall, args: JsonObject) -> None:
    """先核对员工的工作区编辑权与可写状态，再按现行资源类型检查环境等领域权限。"""
    from srv.workspaces.services.access_orm import authorize_workspace_member

    access = asset_change_access(args)
    workspace = authorize_workspace_member(
        call.alias, call.employee_id, args["workspaceId"], access.permission, write=True
    )
    kind = access.kind
    if access.resource_id is not None:
        kind = get_workspace_resource(call.alias, workspace.business_id, access.resource_id).kind
    assert kind is not None
    permission = access.resource_permission(kind)
    if permission != access.permission:
        authorize_workspace_member(
            call.alias, call.employee_id, workspace.business_id, permission, write=True
        )


def _checked_content(content: JsonObject, kind: str, editor: str) -> None:
    check_document(kind, content)
    if not draft_content_is_model_safe(content):
        raise Problem(422, "RESOURCE_EDITOR_REQUIRED", f"Use the VeriQ resource editor: {editor}")


def _diff(path: str, before: object, after: object) -> JsonObject:
    return {"path": path, "changeType": "UPDATE", "before": before, "after": after}


class AssetChanges:
    """把可由模型安全提交的资源草稿变更分为预览、基准复核和原授权执行，沿用领域服务的写规则。"""

    def __init__(self, settings: Settings):
        self.settings = settings

    def preview(self, call: OrmApprovalCall, args: JsonObject) -> ApprovalPreview:
        """验证资源类型、工作副本和引用边界，冻结安全变更摘要、相关资源编号及现行修订供网页审批。"""
        workspace_id = args["workspaceId"]
        change = args["change"]
        action = change["action"]
        from srv.resources.resource_references_orm import require_active_draft_references

        resource = (
            None
            if action == "CREATE"
            else get_workspace_resource(call.alias, workspace_id, change["resourceId"])
        )
        kind = change["kind"] if resource is None else resource.kind
        editor = resource_editor_url(
            self.settings,
            workspace_id,
            kind,
            resource.business_id if resource is not None else None,
        )
        if kind not in CONFIGURABLE_KINDS:
            raise Problem(
                422, "RESOURCE_EDITOR_REQUIRED", f"Use the VeriQ resource editor: {editor}"
            )
        if len(canonical_bytes(change)) > MAX_RESOURCE_PROPOSAL_BYTES:
            raise Problem(413, "PAYLOAD_TOO_LARGE", f"Use the VeriQ resource editor: {editor}")

        if resource is None:
            if (
                workspace_resources(call.alias, workspace_id)
                .filter(kind=kind, key=change["key"])
                .exists()
            ):
                raise Problem(409, "RESOURCE_KEY_EXISTS", "Resource key is already retained")
            content = change["content"]
            _checked_content(content, kind, editor)
            require_active_draft_references(call.alias, workspace_id, content)
            base: JsonObject = {}
            diff = [
                {"path": f"/{field}", "changeType": "ADD", "after": change[field]}
                for field in ("kind", "key", "name", "content")
            ]
            name = change["name"]
        else:
            draft = get_workspace_draft(call.alias, workspace_id, resource.business_id)
            if len(
                canonical_bytes(draft.document_json)
            ) > 64 * 1024 or not draft_content_is_model_safe(draft.document_json):
                raise Problem(
                    422, "RESOURCE_EDITOR_REQUIRED", f"Use the VeriQ resource editor: {editor}"
                )
            content = None
            name = resource.name
            base = {
                "name": name,
                "status": resource.status,
                "latestVersionId": (
                    resource.latest_version_id if resource.has_latest_version_id else None
                ),
            }
            if action == "UPDATE_DRAFT":
                if resource.status == "ARCHIVED":
                    raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
                require_draft_revision(draft, change["revision"])
                content = change["content"]
                _checked_content(content, kind, editor)
                require_active_draft_references(call.alias, workspace_id, content)
                base["revision"] = draft.revision
                before, after = draft.document_json["document"], content["document"]
                diff = []
                for key in sorted(before.keys() | after.keys()):
                    if key not in after:
                        diff.append(
                            {
                                "path": f"/document/{key}",
                                "changeType": "REMOVE",
                                "before": before[key],
                            }
                        )
                    elif key not in before:
                        diff.append(
                            {"path": f"/document/{key}", "changeType": "ADD", "after": after[key]}
                        )
                    elif canonical_bytes(before[key]) != canonical_bytes(after[key]):
                        diff.append(_diff(f"/document/{key}", before[key], after[key]))
            else:
                if (change["expectedName"], change["expectedStatus"]) != (name, resource.status):
                    raise Problem(409, "RESOURCE_CHANGED", "Reload the resource metadata")
                base["revision"] = draft.revision
                diff = []
                if change.get("name", name) != name:
                    diff.append(_diff("/name", name, change["name"]))
                if "archived" in change and change["archived"] != (resource.status == "ARCHIVED"):
                    diff.append(
                        _diff("/archived", resource.status == "ARCHIVED", change["archived"])
                    )
                if not diff:
                    raise Problem(422, "INVALID_ARGUMENTS", "Choose a metadata field to change")
        return ApprovalPreview(
            action=action,
            summary=f"{action.replace('_', ' ').title()} {kind}: {name}",
            diff=diff,
            reference_ids=(
                sorted({vid for vid, _ in asset_references(content)})[:100] if content else []
            ),
            base_revisions=base,
        )

    def is_current(self, call: OrmApprovalCall, args: JsonObject, base: JsonObject) -> bool:
        """在预览确定的工作区重新读取相同资源，确认草稿修订及原业务键关联的显示状态仍与审批基准一致。"""
        change = args["change"]
        if change["action"] == "CREATE":
            return True
        workspace_id = args["workspaceId"]
        resource = get_workspace_resource(call.alias, workspace_id, change["resourceId"])
        draft = get_workspace_draft(call.alias, workspace_id, resource.business_id)
        if draft.revision != base["revision"]:
            code = "STALE_REVISION" if change["action"] == "UPDATE_DRAFT" else "RESOURCE_CHANGED"
            raise StaleApproval(code, "The resource draft changed; prepare a new review")
        version_id = resource.latest_version_id if resource.has_latest_version_id else None
        if (resource.name, resource.status, version_id) != (
            base["name"],
            base["status"],
            base["latestVersionId"],
        ):
            raise StaleApproval("RESOURCE_CHANGED", "The resource metadata changed")
        return True

    def execute(self, call: OrmApprovalCall, args: JsonObject) -> JsonObject:
        """在已批准的员工事务按冻结变更执行创建、保存草稿或元数据更新，返回领域服务实际写入的结果。"""
        from srv.resources.resource_references_orm import require_active_draft_references

        assert call.operation_id is not None
        workspace_id = args["workspaceId"]
        change = args["change"]
        if "content" in change:
            require_active_draft_references(call.alias, workspace_id, change["content"])
        action = change["action"]
        if action == "CREATE":
            request = {k: change[k] for k in ("kind", "key", "name", "content")}
            resource, _ = create_resource_draft(
                call.alias,
                call.employee_id,
                workspace_id,
                {**request, "clientDraftId": call.operation_id},
                self.settings,
            )
            return {
                "resourceId": resource.business_id,
                "revision": 1,
                "status": resource.status,
                "documentHash": document_hash(change["content"]),
            }
        resource_id = change["resourceId"]
        resource = get_workspace_resource(call.alias, workspace_id, resource_id)
        if action == "UPDATE_DRAFT":
            draft = save_resource_draft(
                call.alias,
                call.employee_id,
                resource,
                change["revision"],
                change["content"],
                self.settings,
            )
            return {
                "resourceId": resource_id,
                "revision": draft.revision,
                "documentHash": document_hash(draft.document_json),
            }
        update_resource_metadata(
            call.alias,
            call.employee_id,
            resource,
            change.get("name", resource.name),
            change.get("archived"),
        )
        return {"resourceId": resource_id, "status": resource.status}


def authorize_asset_publication(call: OrmApprovalCall, args: JsonObject) -> None:
    """核对当前员工的发布权限和活动资源范围，环境资源另行要求适用的具体领域权限。"""
    from srv.workspaces.services.access_orm import authorize_workspace_member

    access = asset_publication_access(args)
    workplace = authorize_workspace_member(
        call.alias, call.employee_id, args["workspaceId"], access.permission, write=True
    )
    assert access.resource_id is not None
    asset = get_workspace_resource(call.alias, workplace.business_id, access.resource_id)
    permission = access.resource_permission(asset.kind)
    if permission != access.permission:
        authorize_workspace_member(
            call.alias, call.employee_id, workplace.business_id, permission, write=True
        )
    if asset.status == "ARCHIVED":
        raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")


def validation_progress(
    alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
) -> JsonObject:
    """读取当前工作区的校验作业，投影安全状态、受限编译诊断和可用回执，区分设备与服务端编译来源。"""
    job = get_workspace_job(alias, workspace.business_id, args["jobId"])
    if job.kind != "VALIDATE":
        raise Problem(404, "JOB_NOT_FOUND", "Validation job not found")
    detail = job_details(alias, job)
    result = {
        "jobId": job.business_id,
        "kind": job.kind,
        "state": job.state,
        **{k: detail[k] for k in ("outcome", "waitReason") if k in detail},
    }
    if job.server_compilation_id is not None and job.active_attempt_id is None:
        if "errorCode" in detail:
            result["errorCode"] = detail["errorCode"]
        if "diagnostics" in detail:
            result["diagnostics"] = [
                {k: item[k] for k in ("code", "path", "pathStatus")}
                for item in detail["diagnostics"][:20]
                if not validate_schema("CompilerDiagnosticV1", item)
            ]
    elif detail.get("errorCode") in _schema()["$defs"]["ProtectedExecutionErrorCode"]["enum"]:
        result["errorCode"] = detail["errorCode"]
    if job.outcome == "PASSED" or job.state == "FINISHED" and job.outcome is None:
        try:
            receipt = get_validation_receipt(alias, job)
        except Problem as problem:
            if problem.code != "VALIDATION_RECEIPT_UNAVAILABLE":
                raise
        else:
            result["receipt"] = {
                "id": receipt.business_id,
                "resourceId": receipt.resource_id,
                "revision": receipt.revision,
                "sourceHash": receipt.source_hash,
                "engineVersion": receipt.engine_version,
            }
    return result


class AssetValidation:
    """复用资源校验与发布服务处理审批步骤，当前草稿修订、编译引擎和持久回执共同确定发布来源。"""

    def __init__(self, settings: Settings):
        self.settings = settings

    def _check_tool_draft(self, workspace: str, rid: str, kind: str, document: JsonObject) -> None:
        if kind not in CONFIGURABLE_KINDS or not draft_content_is_model_safe(document):
            url = resource_editor_url(self.settings, workspace, kind, rid)
            raise Problem(422, "RESOURCE_EDITOR_REQUIRED", f"Use the VeriQ resource editor: {url}")

    def enqueue(
        self, alias: str, employee_id: str, database: Database, args: JsonObject
    ) -> tuple[JsonObject, Callable[[], None] | None]:
        """核对当前员工、草稿修订与工具范围后冻结校验输入，返回数据库作业以及提交后可用的工作器通知。"""
        from srv.execution.services.local_compiler import local_compiler_for
        from srv.resources.services.resource_queries import (
            get_workspace_draft,
            get_workspace_resource,
        )
        from srv.resources.services.validation_orm import (
            enqueue_resource_validation,
            freeze_validation_draft,
        )
        from srv.workspaces.services.access_orm import authorize_workspace_member

        workspace = authorize_workspace_member(
            alias, employee_id, args["workspaceId"], Permission.EDIT, write=True
        )
        workspace_id, rid, revision = workspace.business_id, args["resourceId"], args["revision"]
        resource = get_workspace_resource(alias, workspace_id, rid)
        if resource.kind == "ENVIRONMENT":
            authorize_workspace_member(
                alias, employee_id, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True
            )
        if resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
        draft = get_workspace_draft(alias, workspace_id, rid)
        require_draft_revision(draft, revision)
        self._check_tool_draft(workspace_id, rid, resource.kind, draft.document_json)
        target = SnapshotTarget(workspace_id, rid, resource.kind, revision, draft.document_json)
        snapshot = freeze_validation_draft(alias, self.settings, employee_id, target)
        engine = self.settings.validation_engine_version
        local = local_compiler_for(database, engine)
        job, created = enqueue_resource_validation(
            alias, employee_id, workspace_id, rid, revision, engine, snapshot, local
        )
        return {
            "jobId": job.business_id,
            "resourceId": rid,
            "revision": revision,
            "sourceHash": snapshot["sourceHash"],
            "engineVersion": engine,
            "state": job.state,
        }, (local.notify_queued if created and local is not None else None)

    def preview(self, call: OrmApprovalCall, args: JsonObject) -> ApprovalPreview:
        """检查当前草稿修订及已有校验回执，在发布预览中冻结源摘要、基准修订和可追溯的回执编号。"""
        from srv.resources.services.publication_orm import verify_resource_publication

        workspace_id = args["workspaceId"]
        rid, revision = args["resourceId"], args["revision"]
        resource = get_workspace_resource(call.alias, workspace_id, rid)
        draft = get_workspace_draft(call.alias, workspace_id, rid)
        require_draft_revision(draft, revision)
        self._check_tool_draft(workspace_id, rid, resource.kind, draft.document_json)
        job = get_workspace_job(call.alias, workspace_id, args["validationJobId"])
        receipt = get_validation_receipt(call.alias, job)
        _, snapshot = verify_resource_publication(
            call.alias,
            self.settings,
            call.employee_id,
            resource,
            draft,
            revision,
            receipt.business_id,
        )
        diff = [
            {"path": f"/{key}", "changeType": "SET", "after": value}
            for key, value in (
                ("resourceId", rid),
                ("revision", revision),
                ("sourceHash", snapshot["sourceHash"]),
                ("validationReceiptId", receipt.business_id),
            )
        ]
        return ApprovalPreview(
            action="PUBLISH_RESOURCE",
            summary=f"Publish {resource.name} at draft revision {revision}",
            diff=diff,
            reference_ids=[rid, job.business_id, receipt.business_id],
            base_revisions={"revision": revision, "receiptId": receipt.business_id},
        )

    def is_current(self, call: OrmApprovalCall, args: JsonObject, base: JsonObject) -> bool:
        """用原审批确定的工作区和修订重新读取草稿，发现基准变化时要求员工重新准备审阅。"""
        draft = get_workspace_draft(call.alias, args["workspaceId"], args["resourceId"])
        if draft.revision != base["revision"]:
            raise StaleApproval(
                "STALE_REVISION", "The resource draft changed; prepare a new review"
            )
        return True

    def publish(self, call: OrmApprovalCall, args: JsonObject) -> JsonObject:
        """按获批的原校验回执复核同一资源及修订，再原子保存发布版本、依赖与工作区审计。"""
        from srv.resources.services.publication_orm import (
            publish_verified_resource,
            verify_resource_publication,
        )

        assert call.approval_base is not None
        workspace_id, rid = args["workspaceId"], args["resourceId"]
        resource = get_workspace_resource(call.alias, workspace_id, rid)
        draft = get_workspace_draft(call.alias, workspace_id, rid)
        receipt, snapshot = verify_resource_publication(
            call.alias,
            self.settings,
            call.employee_id,
            resource,
            draft,
            args["revision"],
            call.approval_base["receiptId"],
        )
        version, _ = publish_verified_resource(
            call.alias, call.employee_id, resource, draft, receipt, snapshot
        )
        return {
            "resourceId": version.resource_id,
            "versionId": version.business_id,
            "versionNo": version.version_no,
            "sha256": version.sha256,
        }
