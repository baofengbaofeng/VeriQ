"""通过现有资源服务生成资产审批预览和执行变更，应用前复核冻结草稿修订、资源状态或发布回执。"""

from urllib.parse import quote, urlencode

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import Permission, WorkspaceScope
from ..contracts import _schema, canonical_bytes, validate_schema
from ..credentials.registry import IdentityRegistry
from ..db import Resource, User
from ..repositories.resource import ResourceRepository
from ..service import Problem
from ..settings import Settings
from .agent_resource_drafts import (
    CONFIGURABLE_KINDS,
    MAX_RESOURCE_PROPOSAL_BYTES,
    draft_content_is_model_safe,
    require_draft_version_references,
)
from .mcp_operations import ApprovalAccess, ApprovalPreview, EmployeeCall, JsonObject, StaleApproval
from .publish import PublishService, validation_receipt
from .resource import ResourceService, asset_references, check_document, document_hash, job_detail
from .workspace import WorkspaceRepository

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
    path = _RESOURCE_PATHS[kind]
    suffix = "/" + quote(resource_id, safe="") if resource_id else ""
    query = urlencode({"workspaceId": workspace_id})
    return f"{settings.public_url}/resources/{path}{suffix}?{query}"


def asset_change_access(args: JsonObject) -> ApprovalAccess:
    change = args["change"]
    kind = change.get("kind")
    return ApprovalAccess(
        permission=Permission.EDIT,
        resource_id=change["resourceId"] if kind is None else None,
        kind=kind,
    )


def asset_publication_access(args: JsonObject) -> ApprovalAccess:
    return ApprovalAccess(
        permission=Permission.PUBLISH, resource_id=args["resourceId"], active_resource=True
    )


async def authorize_asset_change(session: AsyncSession, user: User, args: JsonObject) -> None:
    scope = WorkspaceScope(args["workspaceId"])
    access = asset_change_access(args)
    await WorkspaceRepository(session, scope).authorize(user, access.permission, write=True)
    kind = access.kind
    if access.resource_id is not None:
        kind = (await ResourceRepository(session, scope).resource(access.resource_id)).kind
    assert kind is not None
    await ResourceService(session, user).authorize(scope, kind, access.permission)


def _checked_content(content: JsonObject, kind: str, editor: str) -> None:
    check_document(kind, content)
    if not draft_content_is_model_safe(content):
        raise Problem(422, "RESOURCE_EDITOR_REQUIRED", f"Use the VeriQ resource editor: {editor}")


def _diff(path: str, before: object, after: object) -> JsonObject:
    return {"path": path, "changeType": "UPDATE", "before": before, "after": after}


class AssetChanges:
    def __init__(self, settings: Settings):
        self.settings = settings

    async def preview(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject
    ) -> ApprovalPreview:
        scope = WorkspaceScope(args["workspaceId"])
        change = args["change"]
        action = change["action"]
        service = ResourceService(session, call.user)
        repo = ResourceRepository(session, scope)
        resource = None if action == "CREATE" else await repo.resource(change["resourceId"])
        kind = change["kind"] if resource is None else resource.kind
        editor = resource_editor_url(
            self.settings, scope.workspace_id, kind, resource.id if resource is not None else None
        )
        if kind not in CONFIGURABLE_KINDS:
            raise Problem(
                422, "RESOURCE_EDITOR_REQUIRED", f"Use the VeriQ resource editor: {editor}"
            )
        if len(canonical_bytes(change)) > MAX_RESOURCE_PROPOSAL_BYTES:
            raise Problem(413, "PAYLOAD_TOO_LARGE", f"Use the VeriQ resource editor: {editor}")

        if resource is None:
            exists = await session.scalar(
                select(Resource.id).where(
                    Resource.workspace_id == scope.workspace_id,
                    Resource.kind == kind,
                    Resource.key == change["key"],
                )
            )
            if exists is not None:
                raise Problem(409, "RESOURCE_KEY_EXISTS", "Resource key is already retained")
            content = change["content"]
            _checked_content(content, kind, editor)
            await require_draft_version_references(session, scope, content)
            base: JsonObject = {}
            diff = [
                {"path": f"/{field}", "changeType": "ADD", "after": change[field]}
                for field in ("kind", "key", "name", "content")
            ]
            name = change["name"]
        else:
            draft = await repo.draft(resource.id)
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
                "latestVersionId": resource.latest_version_id,
            }
            if action == "UPDATE_DRAFT":
                await service.editable(scope, resource.id)
                service.require_revision(draft, change["revision"])
                content = change["content"]
                _checked_content(content, kind, editor)
                await require_draft_version_references(session, scope, content)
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

    async def is_current(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject, base: JsonObject
    ) -> bool:
        change = args["change"]
        if change["action"] == "CREATE":
            return True
        scope = WorkspaceScope(args["workspaceId"])
        repo = ResourceRepository(session, scope)
        resource = await repo.resource(change["resourceId"])
        draft = await repo.draft(resource.id)
        if draft.revision != base["revision"]:
            code = "STALE_REVISION" if change["action"] == "UPDATE_DRAFT" else "RESOURCE_CHANGED"
            raise StaleApproval(code, "The resource draft changed; prepare a new review")
        if (resource.name, resource.status, resource.latest_version_id) != (
            base["name"],
            base["status"],
            base["latestVersionId"],
        ):
            raise StaleApproval("RESOURCE_CHANGED", "The resource metadata changed")
        return True

    async def execute(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject
    ) -> JsonObject:
        assert call.operation_id is not None
        scope = WorkspaceScope(args["workspaceId"])
        change = args["change"]
        if "content" in change:
            await require_draft_version_references(session, scope, change["content"])
        service = ResourceService(session, call.user)
        action = change["action"]
        if action == "CREATE":
            request = {k: change[k] for k in ("kind", "key", "name", "content")}
            result = await service.create(scope, {**request, "clientDraftId": call.operation_id})
            return {
                "resourceId": result["id"],
                "revision": 1,
                "status": result["status"],
                "documentHash": document_hash(change["content"]),
            }
        resource_id = change["resourceId"]
        if action == "UPDATE_DRAFT":
            draft = await service.update_draft(
                scope, resource_id, change["revision"], change["content"]
            )
            return {
                "resourceId": resource_id,
                "revision": draft["revision"],
                "documentHash": draft["documentHash"],
            }
        metadata = {k: change[k] for k in ("name", "archived") if k in change}
        result = await service.update_metadata(scope, resource_id, metadata)
        return {"resourceId": resource_id, "status": result["status"]}


async def authorize_asset_validation(session: AsyncSession, user: User, args: JsonObject) -> None:
    await ResourceService(session, user).editable(
        WorkspaceScope(args["workspaceId"]), args["resourceId"]
    )


async def authorize_asset_publication(session: AsyncSession, user: User, args: JsonObject) -> None:
    access = asset_publication_access(args)
    assert access.resource_id is not None
    await ResourceService(session, user).editable(
        WorkspaceScope(args["workspaceId"]), access.resource_id, access.permission
    )


class AssetValidation:
    def __init__(self, settings: Settings):
        self.settings = settings

    def service(self, session: AsyncSession, user: User) -> PublishService:
        return PublishService(
            session,
            user,
            IdentityRegistry(),
            engine_version=self.settings.validation_engine_version,
            settings=self.settings,
        )

    async def checked_draft(self, repo: ResourceRepository, rid: str, revision: int) -> None:
        resource = await repo.resource(rid)
        draft = await repo.draft(rid)
        ResourceService.require_revision(draft, revision)
        if resource.kind not in CONFIGURABLE_KINDS or not draft_content_is_model_safe(
            draft.document_json
        ):
            url = resource_editor_url(self.settings, resource.workspace_id, resource.kind, rid)
            raise Problem(422, "RESOURCE_EDITOR_REQUIRED", f"Use the VeriQ resource editor: {url}")

    async def validate(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject
    ) -> JsonObject:
        scope = WorkspaceScope(args["workspaceId"])
        rid, revision = args["resourceId"], args["revision"]
        await self.checked_draft(ResourceRepository(session, scope), rid, revision)
        service = self.service(session, call.user)
        preview = await service.preview(scope, rid)
        job = await service.validate(scope, rid, revision, preview["sourceHash"])
        return {
            "jobId": job["id"],
            "resourceId": rid,
            "revision": revision,
            "sourceHash": preview["sourceHash"],
            "engineVersion": preview["engineVersion"],
            "state": job["state"],
        }

    async def progress(
        self, session: AsyncSession, _call: EmployeeCall, args: JsonObject
    ) -> JsonObject:
        repo = ResourceRepository(session, WorkspaceScope(args["workspaceId"]))
        job = await repo.job(args["jobId"])
        if job.kind != "VALIDATE":
            raise Problem(404, "JOB_NOT_FOUND", "Validation job not found")
        detail = await job_detail(session, job)
        result = {
            "jobId": job.id,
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
                receipt = await validation_receipt(repo, job)
            except Problem as problem:
                if problem.code != "VALIDATION_RECEIPT_UNAVAILABLE":
                    raise
            else:
                result["receipt"] = {
                    "id": receipt.id,
                    "resourceId": receipt.resource_id,
                    "revision": receipt.revision,
                    "sourceHash": receipt.source_hash,
                    "engineVersion": receipt.engine_version,
                }
        return result

    async def preview(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject
    ) -> ApprovalPreview:
        scope = WorkspaceScope(args["workspaceId"])
        repo = ResourceRepository(session, scope)
        rid, revision = args["resourceId"], args["revision"]
        await self.checked_draft(repo, rid, revision)
        job = await repo.job(args["validationJobId"])
        receipt = await validation_receipt(repo, job)
        resource, _, _, snapshot = await self.service(session, call.user).check_publication(
            scope, rid, revision, receipt.id
        )
        diff = [
            {"path": f"/{key}", "changeType": "SET", "after": value}
            for key, value in (
                ("resourceId", rid),
                ("revision", revision),
                ("sourceHash", snapshot["sourceHash"]),
                ("validationReceiptId", receipt.id),
            )
        ]
        return ApprovalPreview(
            action="PUBLISH_RESOURCE",
            summary=f"Publish {resource.name} at draft revision {revision}",
            diff=diff,
            reference_ids=[rid, job.id, receipt.id],
            base_revisions={"revision": revision, "receiptId": receipt.id},
        )

    async def is_current(
        self, session: AsyncSession, _call: EmployeeCall, args: JsonObject, base: JsonObject
    ) -> bool:
        repo = ResourceRepository(session, WorkspaceScope(args["workspaceId"]))
        if (await repo.draft(args["resourceId"])).revision != base["revision"]:
            raise StaleApproval(
                "STALE_REVISION", "The resource draft changed; prepare a new review"
            )
        return True

    async def publish(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject
    ) -> JsonObject:
        assert call.approval_base is not None
        version = await self.service(session, call.user).publish(
            WorkspaceScope(args["workspaceId"]),
            args["resourceId"],
            args["revision"],
            call.approval_base["receiptId"],
        )
        return {
            "resourceId": version["resourceId"],
            "versionId": version["id"],
            "versionNo": version["versionNo"],
            "sha256": version["sha256"],
        }
