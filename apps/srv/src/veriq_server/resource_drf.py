"""已授权资源的原生元数据、草稿、固定版本和依赖入口。"""

from collections.abc import Callable
from typing import Any
from uuid import NAMESPACE_URL, uuid4, uuid5

from asgiref.sync import async_to_sync, sync_to_async
from django.db.models import CharField, Q, QuerySet, Subquery
from django.db.models.functions import Cast, Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .artifact_orm import database_utc, store_native_artifact
from .auth.authorization import Permission
from .contracts import canonical_bytes
from .control_orm import (
    JobRow,
    ResourceDependencyRow,
    ResourceDraftRow,
    ResourceRow,
    ResourceVersionRow,
    WorkspaceRow,
)
from .db import Database
from .native_control import DjangoQueryArguments, NativeAPIView, native_employee, native_state
from .pagination import Page
from .resource_references_orm import authorize_native_dataset, freeze_native_identities
from .service import Problem, now, stamp
from .services.agent_form_receipts import FORM_ORIGIN_HEADER
from .services.connected_datasets import http_capabilities, project_source
from .services.local_compiler import LOCAL_COMPILER_PREFERENCE, local_compiler_for
from .services.resource import (
    DATASET_WRITE_BODY_LIMIT,
    SnapshotTarget,
    check_draft_document,
    document_hash,
    job_dto,
    read_resource_write,
    validation_can_retry,
    validation_snapshot,
)
from .settings import Settings
from .workspace_drf import (
    authorize_workspace,
    record_workspace_audit,
    record_workspace_form_receipt,
)


class ResourceUpdate(serializers.Serializer[Any]):
    name = serializers.CharField(trim_whitespace=False)
    archived = serializers.BooleanField(required=False)


class ResourceCreate(serializers.Serializer[Any]):
    kind = serializers.CharField(trim_whitespace=False)
    key = serializers.CharField(trim_whitespace=False)
    name = serializers.CharField(trim_whitespace=False)
    content = serializers.DictField()
    clientDraftId = serializers.CharField(trim_whitespace=False, required=False)


class ResourceDraftWrite(serializers.Serializer[Any]):
    revision = serializers.IntegerField()
    content = serializers.DictField()


class ValidationRequest(serializers.Serializer[Any]):
    revision = serializers.IntegerField()
    sourceHash = serializers.CharField(trim_whitespace=False)


def _resources(request: Request, workspace_id: str) -> QuerySet[ResourceRow]:
    return ResourceRow.objects.using(native_state(request).alias).filter(workspace_id=workspace_id)


def workspace_resource(request: Request, workspace_id: str, resource_id: str) -> ResourceRow:
    """读取当前授权范围内实际存在的资源头。"""
    resource = _resources(request, workspace_id).filter(business_id=resource_id).first()
    if resource is None:
        raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
    return resource


def workspace_resource_draft(
    request: Request, workspace_id: str, resource_id: str
) -> ResourceDraftRow:
    """读取资源在本工作区的当前草稿。"""
    row = (
        ResourceDraftRow.objects.using(native_state(request).alias)
        .filter(workspace_id=workspace_id, resource_id=resource_id)
        .first()
    )
    if row is None:
        raise Problem(404, "DRAFT_NOT_FOUND", "Draft not found")
    return row


def _versions(request: Request, workspace_id: str) -> QuerySet[ResourceVersionRow]:
    return ResourceVersionRow.objects.using(native_state(request).alias).filter(
        workspace_id=workspace_id
    )


def resource_metadata(resource: ResourceRow) -> dict[str, str]:
    """导出发布指针及公开元数据，避免包含持久化请求摘要。"""
    result = {
        "id": resource.business_id,
        "workspaceId": resource.workspace_id,
        "kind": resource.kind,
        "key": resource.key,
        "name": resource.name,
        "status": resource.status,
    }
    if resource.has_latest_version_id:
        result["latestVersionId"] = resource.latest_version_id
    return result


def resource_version_representation(version: ResourceVersionRow) -> dict[str, Any]:
    """导出草稿发布所用的不可变资源版本。"""
    return {
        "id": version.business_id,
        "resourceId": version.resource_id,
        "workspaceId": version.workspace_id,
        "versionNo": version.version_no,
        "schemaVersion": "1.0",
        "sha256": version.sha256,
        "content": version.document_json,
        "publishedAt": stamp(version.published_at),
    }


def record_resource_form(
    request: Request, row: ResourceDraftRow, action: str, *, previous_http: bool = False
) -> None:
    """将实际提交关联到合法的私有表单来源。"""
    if FORM_ORIGIN_HEADER not in request.headers:
        return
    kind = row.document_json["kind"]
    if kind == "DATASET" and (
        previous_http or row.document_json["document"].get("source", {}).get("kind") == "HTTP"
    ):
        kind = "HTTP_DATASET"
    if kind in {"ENVIRONMENT", "FIXTURE", "HTTP_DATASET"}:
        record_workspace_form_receipt(
            request,
            row.workspace_id,
            action,
            row.resource_id,
            capability=kind,
            revision=row.revision,
        )


def editable_resource(
    request: Request,
    workspace_id: str,
    resource_id: str,
    permission: Permission = Permission.EDIT,
) -> tuple[WorkspaceRow, ResourceRow]:
    """确认当前写权限以及资源的归档状态，环境资产额外校验专用权限。"""
    workspace = authorize_workspace(request, workspace_id, permission, write=True)
    resource = workspace_resource(request, workspace_id, resource_id)
    if resource.kind == "ENVIRONMENT":
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
    if resource.status == "ARCHIVED":
        raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
    return workspace, resource


class ResourceDetails(NativeAPIView):
    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        return Response(resource_metadata(workspace_resource(request, workspace_id, resource_id)))

    def patch(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        data = self.body(request, "ResourceUpdate", ResourceUpdate)
        workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        row = workspace_resource(request, workspace_id, resource_id)
        if row.kind == "ENVIRONMENT":
            authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        previous = (row.name, row.status)
        row.name = data["name"]
        if (archived := data.get("archived")) is not None:
            row.status = (
                "ARCHIVED" if archived else ("PUBLISHED" if row.has_latest_version_id else "DRAFT")
            )
        if previous != (row.name, row.status):
            if FORM_ORIGIN_HEADER in request.headers:
                record_resource_form(
                    request,
                    workspace_resource_draft(request, workspace_id, resource_id),
                    "resource.updated",
                )
            row.updated_by = native_state(request).actor
            row.save(update_fields=["name", "status", "updated_by"])
        record_workspace_audit(request, workspace, "resource.updated", resource_id)
        return Response(resource_metadata(row))


def _draft_response(row: ResourceDraftRow) -> Response:
    return Response(
        {
            "resourceId": row.resource_id,
            "revision": row.revision,
            "content": row.document_json,
            "updatedAt": stamp(row.updated_at),
            "documentHash": document_hash(row.document_json),
        }
    )


class _ResourceWriter(NativeAPIView):
    config: Settings | None = None
    body_limit = DATASET_WRITE_BODY_LIMIT

    def write_body(
        self, request: Request, schema: str, serializer: type[serializers.Serializer[Any]]
    ) -> dict[str, Any]:
        return read_resource_write(
            len(request._request.body), lambda: self.body(request, schema, serializer)
        )


def create_draft_resource(
    request: Request,
    workspace: WorkspaceRow,
    data: dict[str, Any],
    config: Settings | None,
    *,
    form_action: str = "resource.created",
) -> ResourceRow:
    """创建已授权工作区的资源及首版草稿，和审核回执一起提交。"""
    workspace_id = workspace.business_id
    kind = data["kind"]
    user_id = native_employee(request).business_id
    content = data["content"]
    check_draft_document(workspace_id, user_id, kind, content, config)
    state = native_state(request)
    rows = ResourceRow.objects.using(state.alias)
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
            return replay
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
        created_by=state.actor,
        updated_by=state.actor,
    )
    draft = ResourceDraftRow.objects.using(state.alias).create(
        workspace_id=workspace_id,
        resource_id=identifier,
        revision=1,
        document_json=content,
        last_editor_user_id=user_id,
        updated_at=now(),
        created_by=state.actor,
        updated_by=state.actor,
    )
    record_workspace_audit(request, workspace, "resource.created", identifier)
    record_resource_form(request, draft, form_action)
    return resource


class CreateResource(_ResourceWriter):
    def post(self, request: Request, workspace_id: str) -> Response:
        data = self.write_body(request, "ResourceCreate", ResourceCreate)
        kind = data["kind"]
        permission = Permission.MANAGE_ENVIRONMENT if kind == "ENVIRONMENT" else Permission.EDIT
        workspace = authorize_workspace(request, workspace_id, permission, write=True)
        resource = create_draft_resource(request, workspace, data, self.config)
        return Response(resource_metadata(resource), status=201)


def update_draft_resource(
    request: Request,
    workspace: WorkspaceRow,
    resource_id: str,
    expected_revision: int,
    content: dict[str, Any],
    config: Settings | None,
) -> ResourceDraftRow:
    """在已授权的写事务按修订条件保存草稿。"""
    workspace_id = workspace.business_id
    resource = workspace_resource(request, workspace_id, resource_id)
    if resource.kind == "ENVIRONMENT":
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
    if resource.status == "ARCHIVED":
        raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
    user_id = native_employee(request).business_id
    check_draft_document(workspace_id, user_id, resource.kind, content, config)
    row = workspace_resource_draft(request, workspace_id, resource_id)
    if row.revision != expected_revision:
        raise Problem(409, "STALE_REVISION", "Draft revision changed; reload the draft")
    if row.revision >= 9007199254740991:
        raise Problem(409, "REVISION_LIMIT", "Draft revision limit reached")
    previous_http = (
        FORM_ORIGIN_HEADER in request.headers
        and resource.kind == "DATASET"
        and row.document_json.get("document", {}).get("source", {}).get("kind") == "HTTP"
    )
    row.revision += 1
    row.document_json = content
    row.last_editor_user_id = user_id
    row.updated_at = now()
    row.updated_by = native_state(request).actor
    row.save(
        update_fields=[
            "revision",
            "document_json",
            "last_editor_user_id",
            "updated_at",
            "updated_by",
        ]
    )
    action = "resource.draft_updated"
    record_workspace_audit(request, workspace, action, resource_id)
    record_resource_form(request, row, action, previous_http=previous_http)
    return row


class ResourceDraftDetails(_ResourceWriter):
    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        row = workspace_resource_draft(request, workspace_id, resource_id)
        return _draft_response(row)

    def put(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        data = self.write_body(request, "DraftWrite", ResourceDraftWrite)
        workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        row = update_draft_resource(
            request,
            workspace,
            resource_id,
            data["revision"],
            data["content"],
            self.config,
        )
        return _draft_response(row)


def freeze_validation_draft(
    alias: str,
    settings: Settings,
    employee_id: str,
    target: SnapshotTarget,
) -> dict[str, Any]:
    """冻结校验所需的 Django 持久化视图，所有查询复用同一事务连接。"""
    versions = ResourceVersionRow.objects.using(alias).filter(workspace_id=target.workspace_id)

    async def published(identifier: str) -> ResourceVersionRow:
        version = await versions.filter(business_id=identifier).afirst()
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        return version

    async def verify_dataset(document: dict[str, Any]) -> None:
        await sync_to_async(authorize_native_dataset)(
            alias,
            settings,
            target.workspace_id,
            employee_id,
            document["source"]["environmentVersionId"],
            document,
        )

    async def freeze_identities(roles: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return await sync_to_async(freeze_native_identities)(alias, target.workspace_id, roles)

    return async_to_sync(validation_snapshot)(
        target,
        settings.validation_engine_version,
        published_version=published,
        verify_dataset=verify_dataset,
        freeze_identities=freeze_identities,
    )


class ValidationPreview(NativeAPIView):
    """复用发布的闭包校验计算预览哈希和候选标识。"""

    config: Settings | None = None
    database: Database | None = None

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        assert self.config is not None
        authorize_workspace(request, workspace_id, Permission.VIEW)
        resource = workspace_resource(request, workspace_id, resource_id)
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        target = SnapshotTarget(
            workspace_id,
            resource_id,
            resource.kind,
            draft.revision,
            draft.document_json,
        )
        snapshot = freeze_validation_draft(
            native_state(request).alias,
            self.config,
            native_employee(request).business_id,
            target,
        )
        return Response(
            {
                "resourceId": resource_id,
                "revision": draft.revision,
                "candidateVersionId": snapshot["validationTarget"]["versionId"],
                "documentHash": document_hash(draft.document_json),
                "sourceHash": snapshot["sourceHash"],
                "engineVersion": self.config.validation_engine_version,
            }
        )

    def post(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        assert self.config is not None and self.database is not None
        data = self.body(request, "ValidationRequest", ValidationRequest)
        workspace, resource = editable_resource(request, workspace_id, resource_id)
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        if draft.revision != data["revision"]:
            raise Problem(409, "STALE_REVISION", "Draft revision changed; reload the draft")
        state = native_state(request)
        employee = native_employee(request).business_id
        engine = self.config.validation_engine_version
        target = SnapshotTarget(
            workspace_id, resource_id, resource.kind, draft.revision, draft.document_json
        )
        snapshot = freeze_validation_draft(state.alias, self.config, employee, target)
        if snapshot["sourceHash"] != data["sourceHash"]:
            raise Problem(
                409, "STALE_SOURCE_HASH", "Validation source changed; refresh validation preview"
            )
        key = document_hash(
            {
                "resourceId": resource_id,
                "revision": draft.revision,
                "sourceHash": snapshot["sourceHash"],
            }
        )
        jobs = JobRow.objects.using(state.alias)
        existing = jobs.filter(
            workspace_id=workspace_id, validation_key=key, has_validation_key=True
        ).first()
        if existing is not None:
            if not validation_can_retry(existing, resource_id):
                return Response(job_dto(existing), status=202)
            jobs.filter(pk=existing.pk).update(
                validation_key="", has_validation_key=False, updated_by=state.actor
            )
        job_id = str(uuid4())
        snapshot_hash = store_native_artifact(
            state.alias, workspace_id, canonical_bytes(snapshot), state.actor
        )
        device_source = project_source(snapshot)
        manifest = {
            "schemaVersion": "1.0",
            "workspaceId": workspace_id,
            "jobId": job_id,
            "snapshotSha256": store_native_artifact(
                state.alias, workspace_id, canonical_bytes(device_source), state.actor
            ),
            "engineVersion": engine,
            "kind": "VALIDATE",
            "resourceId": resource_id,
            "revision": draft.revision,
            "sourceHash": snapshot["sourceHash"],
        }
        manifest_hash = store_native_artifact(
            state.alias, workspace_id, canonical_bytes(manifest), state.actor
        )
        local = local_compiler_for(self.database, engine)
        preference = (
            {}
            if local is None
            else {
                "server_compile_preferred_node": local.node_id,
                "has_server_compile_preferred_node": True,
                "server_compile_preferred_until": database_utc(state.alias)
                + LOCAL_COMPILER_PREFERENCE,
                "has_server_compile_preferred_until": True,
            }
        )
        job = jobs.create(
            business_id=job_id,
            workspace_id=workspace_id,
            kind="VALIDATE",
            subject_id=resource_id,
            state="QUEUED",
            snapshot_hash=snapshot_hash,
            manifest_hash=manifest_hash,
            validation_key=key,
            has_validation_key=True,
            required_capabilities={
                "engineVersion": engine,
                "compileAssets": True,
                **({"connectedDatasets": "2.0"} if device_source is not snapshot else {}),
                **http_capabilities(snapshot),
            },
            initiator_user_id=employee,
            created_at=now(),
            created_by=state.actor,
            updated_by=state.actor,
            **preference,
        )
        if local is not None:

            async def notify() -> None:
                local.notify_queued()

            state.after_commit = notify
        action = "resource.validation_queued"
        record_workspace_audit(request, workspace, action, resource_id)
        record_resource_form(request, draft, action)
        return Response(job_dto(job), status=202)


class ResourceVersions(NativeAPIView):
    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        page = Page.read(DjangoQueryArguments(request.query_params))
        versions = _versions(request, workspace_id).filter(resource_id=resource_id)
        if page.q:
            term = page.q.lower()
            versions = versions.alias(
                folded_id=Lower("business_id"), number_text=Cast("version_no", CharField())
            ).filter(Q(folded_id__contains=term) | Q(number_text__contains=term))
        count = versions.count()
        offset = (page.page - 1) * page.size
        rows = (
            versions.order_by("version_no")[offset : offset + page.size] if offset < count else []
        )
        return Response(page.result([resource_version_representation(row) for row in rows], count))


class ResourceVersionDetails(NativeAPIView):
    def get(
        self, request: Request, workspace_id: str, resource_id: str, version_id: str
    ) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        row = (
            _versions(request, workspace_id)
            .filter(resource_id=resource_id, business_id=version_id)
            .first()
        )
        if row is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        return Response(resource_version_representation(row))


class ResourceDependents(NativeAPIView):
    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        page = Page.read(DjangoQueryArguments(request.query_params))
        versions = _versions(request, workspace_id)
        targets = versions.filter(resource_id=resource_id).values("business_id")
        source_versions = (
            ResourceDependencyRow.objects.using(native_state(request).alias)
            .filter(workspace_id=workspace_id, dependency_version_id__in=Subquery(targets))
            .values("version_id")
        )
        source_resources = versions.filter(business_id__in=Subquery(source_versions)).values(
            "resource_id"
        )
        resources = _resources(request, workspace_id).filter(
            business_id__in=Subquery(source_resources)
        )
        if page.q:
            term = page.q.lower()
            resources = resources.alias(folded_name=Lower("name"), folded_key=Lower("key")).filter(
                Q(folded_name__contains=term) | Q(folded_key__contains=term)
            )
        count = resources.count()
        offset = (page.page - 1) * page.size
        rows = (
            resources.order_by("key", "business_id")[offset : offset + page.size]
            if offset < count
            else []
        )
        return Response(page.result([resource_metadata(row) for row in rows], count))


def resource_views(
    config: Settings, db: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    detail = ResourceDetails.as_view()
    draft = ResourceDraftDetails.as_view(config=config)
    validation = ValidationPreview.as_view(config=config, database=db)
    return {
        ("resources", "POST"): CreateResource.as_view(config=config),
        ("resource", "GET"): detail,
        ("resource", "PATCH"): detail,
        ("draft", "GET"): draft,
        ("draft", "PUT"): draft,
        ("validation-preview", "GET"): validation,
        ("validate", "POST"): validation,
        ("versions", "GET"): ResourceVersions.as_view(),
        ("version", "GET"): ResourceVersionDetails.as_view(),
        ("dependents", "GET"): ResourceDependents.as_view(),
    }
