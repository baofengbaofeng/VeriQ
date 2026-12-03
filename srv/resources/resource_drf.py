"""在当前工作区处理资源元数据、草稿及固定版本，校验入口复用发布闭包，依赖目录在数据库分页。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.services.local_compiler import local_compiler_for
from srv.persistence.db import Database
from srv.resources.models import ResourceDraftRow
from srv.resources.native_drafts import (
    create_draft_resource,
    editable_resource,
    record_resource_form,
    update_draft_resource,
    workspace_resource,
    workspace_resource_draft,
)
from srv.resources.services.resource import (
    DATASET_WRITE_BODY_LIMIT,
    SnapshotTarget,
    document_hash,
    job_dto,
    read_resource_write,
)
from srv.resources.services.draft_commands_orm import update_resource_metadata
from srv.resources.services.resource_queries import (
    draft_representation,
    get_workspace_version,
    list_resource_dependents,
    list_resource_versions,
    resource_metadata,
    resource_version_representation,
)
from srv.resources.services.validation_orm import (
    enqueue_resource_validation,
    freeze_validation_draft,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class ResourceUpdate(RequestSerializer[Any]):
    """资源更新正文包含显示名及可选归档状态，原业务键和已发布版本身份继续由持久记录提供。"""

    name = serializers.CharField(trim_whitespace=False)
    archived = serializers.BooleanField(required=False)


class ResourceCreate(RequestSerializer[Any]):
    """资源创建正文指定类型、显示名、业务键和工作副本，调用方可提供稳定草稿编号以支持重放。"""

    kind = serializers.CharField(trim_whitespace=False)
    key = serializers.CharField(trim_whitespace=False)
    name = serializers.CharField(trim_whitespace=False)
    content = serializers.DictField()
    clientDraftId = serializers.CharField(trim_whitespace=False, required=False)


class ResourceDraftWrite(RequestSerializer[Any]):
    """保存工作副本时提交观察到的修订和完整资源文档，领域层核对修订、资源类型及引用边界。"""

    revision = serializers.IntegerField()
    content = serializers.DictField()


class ValidationRequest(RequestSerializer[Any]):
    """校验请求提交草稿修订及预览源摘要，入队时复算闭包并比对来源，以实际冻结输入作为作业依据。"""

    revision = serializers.IntegerField()
    sourceHash = serializers.CharField(trim_whitespace=False)


class ResourceDetails(NativeAPIView):
    """在已授权工作区读取资源头或修改名称与归档状态，环境类资源的更新另需环境管理能力。"""

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """先核对当前工作区查看权限，再读取目标资源的公开元数据及最新已发布版本指针等固定字段。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        return Response(resource_metadata(workspace_resource(request, workspace_id, resource_id)))

    def patch(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """在可写工作区验证编辑权限和资源类型权限，更新名称或归档状态并在本事务写入结果审计。"""
        data = self.body(request, "ResourceUpdate", ResourceUpdate)
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        row = workspace_resource(request, workspace_id, resource_id)
        if row.kind == "ENVIRONMENT":
            authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        changed = update_resource_metadata(
            native_state(request).alias,
            native_employee(request).business_id,
            row,
            data["name"],
            data.get("archived"),
        )
        if changed and FORM_ORIGIN_HEADER in request.headers:
            record_resource_form(
                request,
                workspace_resource_draft(request, workspace_id, resource_id),
                "resource.updated",
            )
        return Response(resource_metadata(row))


def _draft_response(row: ResourceDraftRow) -> Response:
    return Response(draft_representation(row))


class _ResourceWriter(NativeAPIView):
    config: Settings | None = None
    body_limit = DATASET_WRITE_BODY_LIMIT

    def write_body(
        self, request: Request, schema: str, serializer: type[serializers.Serializer[Any]]
    ) -> dict[str, Any]:
        """共享创建和草稿写入的请求体大小约束，使用指定的公开契约与 DRF 序列化器解析正文。"""
        return read_resource_write(
            len(request._request.body), lambda: self.body(request, schema, serializer)
        )


class CreateResource(_ResourceWriter):
    """创建资源和首次工作副本使用同一原生事务，按类型核对编辑或环境管理权限，返回新资源资料。"""

    def post(self, request: Request, workspace_id: str) -> Response:
        """校验正文及当前工作区能力后创建资源与首份草稿，保留业务键、来源请求及适用的表单回执。"""
        data = self.write_body(request, "ResourceCreate", ResourceCreate)
        kind = data["kind"]
        permission = Permission.MANAGE_ENVIRONMENT if kind == "ENVIRONMENT" else Permission.EDIT
        workspace = authorize_workspace(request, workspace_id, permission, write=True)
        resource = create_draft_resource(request, workspace, data, self.config)
        return Response(resource_metadata(resource), status=201)


class ResourceDraftDetails(_ResourceWriter):
    """按已授权资源读取工作副本，保存时复核预期修订和文档内容，避免覆盖另一次成功编辑。"""

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """确认工作区查看权限与资源归属后输出当前草稿，包含修订、完整正文和供后续比对的内容摘要。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        row = workspace_resource_draft(request, workspace_id, resource_id)
        return _draft_response(row)

    def put(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """基于员工所在可写工作区授权保存当前草稿，使用请求修订避免丢失并发结果，并返回更新后的草稿。"""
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


class ValidationPreview(NativeAPIView):
    """预览与实际校验使用发布前相同的闭包冻结规则，计算原始源摘要和候选编号供入队请求比对。"""

    config: Settings | None = None
    database: Database | None = None

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """从现行资源和精确草稿冻结校验预览，返回候选版本、文档摘要、冻结源摘要及配置的引擎版本。"""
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
        """在写事务比对当前草稿修订和新算出的源摘要，登记同一输入的校验作业、审计和表单回执。"""
        assert self.config is not None and self.database is not None
        data = self.body(request, "ValidationRequest", ValidationRequest)
        _, resource = editable_resource(request, workspace_id, resource_id)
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
        local = local_compiler_for(self.database, engine)
        job, created = enqueue_resource_validation(
            state.alias,
            employee,
            workspace_id,
            resource_id,
            draft.revision,
            engine,
            snapshot,
            local,
        )
        if created:
            if local is not None:

                async def notify() -> None:
                    local.notify_queued()

                state.after_commit = notify
            record_resource_form(request, draft, "resource.validation_queued")
        return Response(job_dto(job), status=202)


class ResourceVersions(NativeAPIView):
    """查看权限覆盖本资源的固定版本历史，目录按版本序号稳定分页并保留不可变发布来源信息。"""

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """限定已获准工作区及父资源后按业务编号或版本号检索，计算匹配总数并返回按序号排列的目标页。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        page = Page.read(DjangoQueryArguments(request.query_params))
        return Response(
            list_resource_versions(
                native_state(request).alias, workspace_id, resource_id, page, include_content=True
            )
        )


class ResourceVersionDetails(NativeAPIView):
    """指定版本读取同时要求工作区、父资源与版本标识匹配，读取留存的发布文档和关联回执。"""

    def get(
        self, request: Request, workspace_id: str, resource_id: str, version_id: str
    ) -> Response:
        """核对工作区访问及目标资源归属，从同一资源的版本集合读取明确指定的不可变版本记录。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        row = get_workspace_version(
            native_state(request).alias, workspace_id, resource_id, version_id
        )
        return Response(resource_version_representation(row))


class ResourceDependents(NativeAPIView):
    """从已有版本依赖关系反查工作区内引用目标资源的其他资源，使用可搜索的公开元数据目录。"""

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """先认证目标资源范围，再在数据库沿目标版本与反向依赖查找来源资源，在授权集合内计数分页。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        page = Page.read(DjangoQueryArguments(request.query_params))
        return Response(
            list_resource_dependents(native_state(request).alias, workspace_id, resource_id, page)
        )


def resource_views(
    config: Settings, db: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    """装配资源创建、详情、工作副本、校验及版本依赖入口，向需要冻结或入队的视图注入运行依赖。"""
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
