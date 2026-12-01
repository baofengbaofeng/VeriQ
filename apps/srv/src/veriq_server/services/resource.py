"""资源领域服务：创建资源与草稿、乐观修订更新、校验预览与 VALIDATE 任务投递，身份引用经注册表冻结，
本文件注释描述专属不变量。check_document 按 kind 跑契约；snapshot 冻结依赖与身份；发布由

PublishService 接续。所有突变要求 Workspace 编辑权限并持安装护栏至提交。
"""

import re
from copy import deepcopy
from hashlib import sha256
from typing import Any, Protocol
from uuid import NAMESPACE_URL, uuid4, uuid5

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified

from ..auth.authorization import Permission, WorkspaceScope
from ..contracts import canonical_bytes, asset_source_hash, validate_schema
from ..credentials.registry import validate_browser_sso_scope
from ..datasets.bindings import authorize_dataset
from ..datasets.connection import literal_header
from ..datasets.policy import scoped_connection
from ..settings import Settings
from ..db import Resource, ResourceDraft, ResourceVersion, User, Job, Attempt
from ..repositories.resource import ResourceRepository
from ..service import Problem, audit, now, stamp
from .agent_form_receipts import record_form_receipt
from .local_compiler import queue_validation
from .snapshots import case_step_lists
from .workspace import WorkspaceRepository

ENGINE_VERSION = "0.1.0"
DOCUMENT_LIMIT = 2 * 1024 * 1024
DATASET_DOCUMENT_LIMIT = 10 * 1024 * 1024
SNAPSHOT_LIMIT = 16 * 1024 * 1024
ASSET_LIMIT = 1000
_RETRYABLE_VALIDATION_ERRORS = frozenset(
    {
        "ENGINE_INVENTORY_MISMATCH",
        "ENGINE_NOT_APPROVED",
        "ENGINE_RELEASE_HASH_MISMATCH",
        "ENGINE_RELEASE_UNAVAILABLE",
        "INCOMPLETE_ENGINE_RELEASE",
        "REQUESTER_REVOKED",
        "SERVER_COMPILATION_TIMEOUT",
        "SERVER_COMPILER_EXECUTION_FAILED",
        "SERVER_COMPILER_INSTALL_FAILED",
        "SERVER_COMPILER_NODE_REQUIRED",
        "SERVER_COMPILER_NOT_CONFIGURED",
        "SERVER_COMPILER_TOOL_UNAVAILABLE",
    }
)


def _validation_can_retry(job: Job, resource_id: str) -> bool:
    """只有本资源已关闭租约的服务端故障或授权失效可重试，保留源码诊断与旧设备终态的原有幂等语义。"""
    if (job.kind, job.state, job.outcome, job.subject_id) != (
        "VALIDATE",
        "FINISHED",
        "ERROR",
        resource_id,
    ):
        return False
    result = job.server_compile_result
    if (
        job.server_compilation_id is None
        or job.server_compile_expires_at is not None
        or job.active_attempt_id is not None
        or not isinstance(result, dict)
        or result.get("diagnostics")
    ):
        return False
    code = result.get("errorCode")
    return isinstance(code, str) and code in _RETRYABLE_VALIDATION_ERRORS


class IdentityReferenceRegistry(Protocol):
    """身份引用注册表协议：校验角色引用并在快照时冻结允许的身份集合，IdentityReferenceRegistry 遵守本文件边界。
    IdentityReferenceRegistry 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、
    错误码与调用方契约阅读，勿假设通用成功默认值。
    """

    async def require_role(
        self, session: AsyncSession, scope: WorkspaceScope, role: dict[str, Any]
    ) -> None: ...

    async def freeze(
        self, session: AsyncSession, scope: WorkspaceScope, roles: list[dict[str, Any]]
    ) -> list[dict[str, Any]]: ...


class UnavailableIdentityRegistry:
    """不可用注册表实现，任何引用直接失败，用于测试缺依赖场景，UnavailableIdentityRegistry 遵守本文件边界。
    UnavailableIdentityRegistry 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、
    错误码与调用方契约阅读，勿假设通用成功默认值。
    """

    async def require_role(
        self, session: AsyncSession, scope: WorkspaceScope, role: dict[str, Any]
    ) -> None:
        """UnavailableIdentityRegistry 的 require_role 实现 resource 用例中的对应步骤，处理授权、并发与失败语义。
        require_role 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、
        错误码与调用方契约阅读，勿假设通用成功默认值。
        """
        raise Problem(
            422,
            "UNRESOLVED_IDENTITY_REFERENCE",
            "Authentication adapter and credential references must resolve in this Workspace",
        )

    async def freeze(
        self, session: AsyncSession, scope: WorkspaceScope, roles: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """UnavailableIdentityRegistry 的 freeze 实现 resource 用例中的对应步骤，处理授权、并发与失败语义。
        freeze 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        raise Problem(
            422, "UNRESOLVED_IDENTITY_REFERENCE", "Authentication registry is unavailable"
        )


def document_hash(content: dict[str, Any]) -> str:
    """对资源文档做规范哈希，供草稿修订与校验键比对使用，document_hash 遵守本文件边界，失败返回稳定 Problem。
    document_hash 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    return sha256(canonical_bytes(content)).hexdigest()


def _forbidden_header() -> Problem:
    """草稿写入与结构校验共用不含头名或值的诊断，避免通过保存失败回显用户凭证或部署方的认证配置。"""
    return Problem(
        422, "DATASET_HEADER_FORBIDDEN", "Authentication headers must use a credential binding"
    )


def check_document(kind: str, content: dict[str, Any]) -> None:
    """按资源 kind 选择契约校验文档，失败抛出带问题列表的 Problem，check_document 遵守本文件边界。
    check_document 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    if validate_schema("ResourceDocumentV1", content) or content["kind"] != kind:
        raise Problem(
            422, "INVALID_RESOURCE_DOCUMENT", "Document must match the immutable resource kind"
        )
    source = content["document"].get("source", {}) if kind == "DATASET" else {}
    if source.get("kind") == "HTTP":
        declared = source["auth"].get("header", "").lower()
        if any(not literal_header(h) or h.lower() == declared for h in source["headers"]):
            raise _forbidden_header()
    try:
        raw = canonical_bytes(content)
    except ValueError:
        raise Problem(
            422, "INVALID_RESOURCE_DOCUMENT", "Document must contain portable Unicode JSON"
        ) from None
    limit = DATASET_DOCUMENT_LIMIT if kind == "DATASET" else DOCUMENT_LIMIT
    if len(raw) > limit:
        raise Problem(
            413, "BODY_TOO_LARGE", f"Resource document exceeds {limit // (1024 * 1024)} MiB"
        )


def asset_references(content: dict[str, Any]) -> list[tuple[str, str]]:
    """从文档提取依赖资源引用列表，供快照解析同 Workspace 版本，asset_references 遵守本文件边界，失败返回稳定 Problem。
    asset_references 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、
    错误码与调用方契约阅读，勿假设通用成功默认值。
    """
    kind, doc = content["kind"], content["document"]
    result: list[tuple[str, str]] = []
    if kind == "CASE":
        result.extend((version, "DATASET") for version in doc.get("datasetBindings", {}).values())
        for key, target in [
            ("catalogVersionId", "ELEMENT_CATALOG"),
            ("datasetVersionId", "DATASET"),
            ("fixtureVersionId", "FIXTURE"),
        ]:
            if key in doc:
                result.append((doc[key], target))
    if kind == "SUITE":
        for case in doc["cases"]:
            result.append((case["versionId"], "CASE"))
            if "datasetVersionId" in case:
                result.append((case["datasetVersionId"], "DATASET"))
    assertions = list(doc.get("assertions", [])) if kind == "ASSERTION_TEMPLATE" else []
    if kind in {"CASE", "FLOW"}:
        for _, steps in case_step_lists(doc):
            for step in steps:
                if step["action"] == "callFlow":
                    result.append((step["versionId"], "FLOW"))
                assertions.extend(step.get("beforeAssertions", []))
                assertions.extend(step.get("afterAssertions", []))
    for assertion in assertions:
        if assertion["type"] == "template":
            result.append((assertion["versionId"], "ASSERTION_TEMPLATE"))
    return sorted(set(result))


def resource_dto(row: Resource) -> dict[str, Any]:
    """导出资源头 DTO，含 kind、key、状态与最新版本指针字段，resource_dto 遵守本文件边界，失败返回稳定 Problem。
    resource_dto 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    result = {
        "id": row.id,
        "workspaceId": row.workspace_id,
        "kind": row.kind,
        "key": row.key,
        "name": row.name,
        "status": row.status,
    }
    if row.latest_version_id:
        result["latestVersionId"] = row.latest_version_id
    return result


def draft_dto(row: ResourceDraft) -> dict[str, Any]:
    """导出草稿修订号与完整文档内容，供编辑器加载当前可编辑状态，draft_dto 遵守本文件边界，失败返回稳定 Problem。
    draft_dto 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    return {
        "resourceId": row.resource_id,
        "revision": row.revision,
        "content": row.document_json,
        "updatedAt": stamp(row.updated_at),
        "documentHash": document_hash(row.document_json),
    }


def version_dto(row: ResourceVersion) -> dict[str, Any]:
    """导出不可变版本元数据，供版本列表与详情接口展示，version_dto 遵守本文件边界，失败返回稳定 Problem，
    并在事务提交前完成全部不变量检查。
    version_dto 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    return {
        "id": row.id,
        "resourceId": row.resource_id,
        "workspaceId": row.workspace_id,
        "versionNo": row.version_no,
        "schemaVersion": "1.0",
        "sha256": row.sha256,
        "content": row.document_json,
        "publishedAt": stamp(row.published_at),
    }


def job_dto(row: Job) -> dict[str, Any]:
    """导出校验或任务 Job 的对外字段与当前状态，job_dto 遵守本文件边界，失败返回稳定 Problem，并在事务提交前完成全部不变
    量检查。
    job_dto 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """
    result = {"id": row.id, "workspaceId": row.workspace_id, "kind": row.kind, "state": row.state}
    if row.active_attempt_id:
        result["activeAttemptId"] = row.active_attempt_id
    if row.outcome:
        result["outcome"] = row.outcome
    if row.wait_reason:
        result["waitReason"] = row.wait_reason
    return result


async def job_detail(session: AsyncSession, job: Job) -> dict[str, Any]:
    """从满足条件的服务端编译结果读取作业诊断，存在尝试时只采用同一工作区和作业下的尝试记录。"""
    result = job_dto(job)
    facts = {}
    if (
        job.kind == "VALIDATE"
        and job.state == "FINISHED"
        and job.outcome == "ERROR"
        and job.server_compilation_id is not None
        and job.server_compile_expires_at is None
        and job.active_attempt_id is None
        and isinstance(job.server_compile_result, dict)
    ):
        facts = job.server_compile_result
    if job.active_attempt_id:
        attempt = await session.get(Attempt, job.active_attempt_id)
        if attempt and attempt.workspace_id == job.workspace_id and attempt.job_id == job.id:
            facts = attempt.facts
    code = facts.get("errorCode")
    if isinstance(code, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,79}", code):
        result["errorCode"] = code
    if facts.get("diagnostics"):
        result["diagnostics"] = facts["diagnostics"]
    return result


class ResourceService:
    """编排资源创建、草稿更新、快照与校验投递，强制租户与修订并发控制，ResourceService 遵守本文件边界，失败返回稳定
    Problem。
    ResourceService 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、
    错误码与调用方契约阅读，勿假设通用成功默认值。
    """

    def __init__(
        self,
        session: AsyncSession,
        user: User,
        registry: IdentityReferenceRegistry | None = None,
        *,
        engine_version: str = ENGINE_VERSION,
        settings: Settings | None = None,
        form_origin: str | None = None,
    ):
        """注入会话、用户、设置与身份注册表，供授权与冻结引用，ResourceService.__init__ 遵守本文件边界，失败返回稳定
        Problem。
        __init__ 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        self.session, self.user = session, user
        self.registry = registry or UnavailableIdentityRegistry()
        # 选择值只用于当前服务创建的新快照与任务要求，冻结 sourceHash 随版本变化而变化；这里不修改已有发布对象，
        # 也不把候选选择解释为已获批准的执行发行。
        self.engine_version = engine_version
        self.settings = settings
        self.form_origin = form_origin

    async def record_draft_form(
        self, draft: ResourceDraft, action: str, *, previous_http: bool = False
    ) -> None:
        """仅在已保存的环境、夹具或连接数据集上关联员工表单，回执只写入业务标识和修订；编辑器正文不会复制到对话。"""
        if self.form_origin is None:
            return
        content = draft.document_json
        capability = content["kind"]
        if capability == "DATASET" and (
            previous_http or content["document"].get("source", {}).get("kind") == "HTTP"
        ):
            capability = "HTTP_DATASET"
        if capability in {"ENVIRONMENT", "FIXTURE", "HTTP_DATASET"}:
            await record_form_receipt(
                self.session,
                self.form_origin,
                self.user,
                draft.workspace_id,
                action=action,
                target_id=draft.resource_id,
                capability=capability,
                revision=draft.revision,
            )

    async def authorize(
        self,
        scope: WorkspaceScope,
        kind: str,
        permission: Permission = Permission.EDIT,
        *,
        write: bool = True,
    ) -> None:
        """校验成员对 Workspace 的编辑或查看权限后继续，ResourceService.authorize 遵守本文件边界。
        authorize 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        required = (
            Permission.MANAGE_ENVIRONMENT
            if kind == "ENVIRONMENT" and permission != Permission.VIEW
            else permission
        )
        await WorkspaceRepository(self.session, scope).authorize(self.user, required, write=write)

    async def editable(
        self, scope: WorkspaceScope, resource_id: str, permission: Permission = Permission.EDIT
    ) -> Resource:
        """加载可编辑资源并拒绝归档或只读状态下的写操作，ResourceService.editable 遵守本文件边界，失败返回稳定 Problem。
        editable 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        await WorkspaceRepository(self.session, scope).authorize(self.user, permission, write=True)
        resource = await ResourceRepository(self.session, scope).resource(resource_id)
        await self.authorize(scope, resource.kind, permission)
        if resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
        return resource

    async def dataset_copy_source(
        self, target: WorkspaceScope, source_id: str
    ) -> ResourceRepository:
        """先检查目标可编辑性和来源下载权限，再返回仅能查询来源工作区的仓储，发现和复制共用这个入口。"""
        await self.authorize(target, "DATASET")
        source = WorkspaceScope(source_id)
        await self.authorize(source, "DATASET", Permission.DOWNLOAD, write=False)
        return ResourceRepository(self.session, source)

    async def copy_dataset(self, scope: WorkspaceScope, data: dict[str, Any]) -> dict[str, Any]:
        """以源版本冻结的正文建立独立的目标修订，并在同一事务中为新资源记录可追溯的来源版本标识。"""
        repo = await self.dataset_copy_source(scope, data["sourceWorkspaceId"])
        version = await repo.version(data["sourceDatasetVersionId"])
        resource = await repo.resource(version.resource_id)
        if resource.kind != "DATASET":
            raise Problem(404, "VERSION_NOT_FOUND", "Dataset version not found")
        content = deepcopy(version.document_json)
        source = content["document"].get("source", {})
        if source.get("kind") == "HTTP":
            source.update(connectionRef=None, environmentVersionId=None)
            if source["auth"]["kind"] != "NONE":
                source["auth"].update(secretRef=None, secretVersionId=None)
        result = await self.create(
            scope,
            {
                "kind": "DATASET",
                "key": data["key"],
                "name": data["name"],
                "content": content,
            },
            copied=True,
        )
        audit(
            self.session,
            "dataset.copied",
            self.user.id,
            result["id"],
            workspace_id=scope.workspace_id,
            source_version_id=version.id,
        )
        return result

    def _check_draft(self, scope: WorkspaceScope, kind: str, content: dict[str, Any]) -> None:
        """在草稿首次入库和修订前先检查声明的认证头，再对已选择的精确连接版本检查部署方保留的头名。"""
        check_document(kind, content)
        source = content["document"].get("source", {}) if kind == "DATASET" else {}
        if source.get("kind") == "HTTP" and source["headers"] and source["connectionRef"]:
            target = scoped_connection(
                self.settings.dataset_connections if self.settings else {},
                scope.workspace_id,
                self.user.id,
                source["environmentVersionId"],
                source["connectionRef"],
            )
            if any(h.lower() == target.signature_header.lower() for h in source["headers"]):
                raise _forbidden_header()

    async def create(
        self, scope: WorkspaceScope, data: dict[str, Any], *, copied: bool = False
    ) -> dict[str, Any]:
        """在 Workspace 内创建资源头与初始草稿，key 冲突返回 Problem，ResourceService.create 遵守本文件边界。
        create 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        await self.authorize(scope, data["kind"])
        self._check_draft(scope, data["kind"], data["content"])
        client_id = data.get("clientDraftId")
        request_hash = None
        if client_id:
            resource_id = str(
                uuid5(
                    NAMESPACE_URL,
                    f"veriq:draft:{scope.workspace_id}:{self.user.id}:{client_id.lower()}",
                )
            )
            request = {key: value for key, value in data.items() if key != "clientDraftId"}
            request_hash = sha256(canonical_bytes(request)).hexdigest()
            replay = await self.session.get(Resource, resource_id)
            if replay:
                if (
                    replay.workspace_id != scope.workspace_id
                    or replay.creation_request_hash != request_hash
                ):
                    raise Problem(409, "IDEMPOTENCY_CONFLICT", "Draft creation request changed")
                return resource_dto(replay)
        else:
            resource_id = str(uuid4())
        existing = (
            await self.session.execute(
                select(Resource.id).where(
                    Resource.workspace_id == scope.workspace_id,
                    Resource.kind == data["kind"],
                    Resource.key == data["key"],
                )
            )
        ).scalar_one_or_none()
        if existing:
            raise Problem(
                409, "RESOURCE_KEY_EXISTS", "Resource key is retained, including archived resources"
            )
        resource = Resource(
            id=resource_id,
            workspace_id=scope.workspace_id,
            kind=data["kind"],
            key=data["key"],
            name=data["name"],
            status="DRAFT",
            creation_request_hash=request_hash,
        )
        self.session.add(resource)
        await self.session.flush()
        draft = ResourceDraft(
            resource_id=resource.id,
            workspace_id=scope.workspace_id,
            revision=1,
            document_json=data["content"],
            updated_by=self.user.id,
            updated_at=now(),
        )
        self.session.add(draft)
        audit(
            self.session,
            "resource.created",
            self.user.id,
            resource.id,
            workspace_id=scope.workspace_id,
        )
        await self.record_draft_form(draft, "dataset.copied" if copied else "resource.created")
        return resource_dto(resource)

    async def update_metadata(
        self, scope: WorkspaceScope, resource_id: str, data: dict[str, Any]
    ) -> dict[str, Any]:
        """编辑授权通过后处理重命名或归档，恢复状态由已发布指针决定，浏览器表单仅在元数据变化时保存回执。"""
        await WorkspaceRepository(self.session, scope).authorize(
            self.user, Permission.EDIT, write=True
        )
        repo = ResourceRepository(self.session, scope)
        resource = await repo.resource(resource_id)
        await self.authorize(scope, resource.kind)
        previous = (resource.name, resource.status)
        resource.name = data.get("name", resource.name)
        if "archived" in data:
            if data["archived"]:
                resource.status = "ARCHIVED"
            else:
                resource.status = "PUBLISHED" if resource.latest_version_id else "DRAFT"
        audit(
            self.session,
            "resource.updated",
            self.user.id,
            resource.id,
            workspace_id=scope.workspace_id,
        )
        if self.form_origin is not None and previous != (resource.name, resource.status):
            await self.record_draft_form(await repo.draft(resource.id), "resource.updated")
        return resource_dto(resource)

    async def update_draft(
        self,
        scope: WorkspaceScope,
        resource_id: str,
        expected_revision: int,
        document: dict[str, Any],
    ) -> dict[str, Any]:
        """按 revision 乐观更新草稿文档，冲突返回版本冲突错误，ResourceService.update_draft 遵守本文件边界。
        update_draft 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、
        错误码与调用方契约阅读，勿假设通用成功默认值。
        """
        resource = await self.editable(scope, resource_id)
        self._check_draft(scope, resource.kind, document)
        draft = await ResourceRepository(self.session, scope).draft(resource_id)
        self.require_revision(draft, expected_revision)
        if draft.revision >= 9007199254740991:
            raise Problem(409, "REVISION_LIMIT", "Draft revision limit reached")
        draft.revision += 1
        previous_http = (
            self.form_origin is not None
            and resource.kind == "DATASET"
            and draft.document_json.get("document", {}).get("source", {}).get("kind") == "HTTP"
        )
        draft.document_json, draft.updated_by, draft.updated_at = document, self.user.id, now()
        # JSON 的布尔值与数值可能按 Python 相等，修订提交仍须写入实际新文档。
        flag_modified(draft, "document_json")
        audit(
            self.session,
            "resource.draft_updated",
            self.user.id,
            resource.id,
            workspace_id=scope.workspace_id,
        )
        await self.record_draft_form(draft, "resource.draft_updated", previous_http=previous_http)
        return draft_dto(draft)

    @staticmethod
    def require_revision(draft: ResourceDraft, revision: int) -> None:
        """断言草稿 revision 匹配请求，防止丢失更新写入，ResourceService.require_revision 遵守本文件边界。
        require_revision 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、
        错误码与调用方契约阅读，勿假设通用成功默认值。
        """
        if draft.revision != revision:
            raise Problem(409, "STALE_REVISION", "Draft revision changed; reload the draft")

    async def snapshot(
        self, scope: WorkspaceScope, resource: Resource, draft: ResourceDraft
    ) -> dict[str, Any]:
        """冻结依赖版本与身份引用，生成校验快照产物哈希，ResourceService.snapshot 遵守本文件边界，失败返回稳定 Problem。
        snapshot 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        repo = ResourceRepository(self.session, scope)
        check_document(resource.kind, draft.document_json)
        root_id = str(
            uuid5(
                NAMESPACE_URL,
                f"veriq:{scope.workspace_id}:{resource.id}:{draft.revision}:{document_hash(draft.document_json)}",
            )
        )
        assets: dict[str, dict[str, Any]] = {}
        visiting: set[str] = set()
        source_size = 0
        auth_adapters: dict[str, dict[str, Any]] = {}

        async def visit(version_id: str, resource_id: str, content: dict[str, Any]) -> None:
            nonlocal source_size
            if version_id in visiting:
                raise Problem(422, "DEPENDENCY_CYCLE", "Version dependency cycle")
            if version_id in assets:
                return
            if len(assets) + len(visiting) >= ASSET_LIMIT or len(visiting) >= 100:
                raise Problem(
                    422, "DEPENDENCY_LIMIT", "Dependency closure exceeds 1000 assets or depth 100"
                )
            visiting.add(version_id)
            check_document(content["kind"], content)
            asset = {
                "resourceId": resource_id,
                "versionId": version_id,
                "sha256": document_hash(content),
                **content,
            }
            source_size += len(canonical_bytes(asset))
            if source_size > SNAPSHOT_LIMIT:
                raise Problem(413, "SNAPSHOT_TOO_LARGE", "Dependency snapshot exceeds 16 MiB")
            doc = content["document"]
            if content["kind"] == "DATASET" and doc.get("source", {}).get("kind") == "HTTP":
                await authorize_dataset(
                    self.session,
                    self.settings,
                    scope.workspace_id,
                    self.user.id,
                    doc["source"]["environmentVersionId"],
                    doc,
                )
            if content["kind"] == "ENVIRONMENT":
                identities = [*content["document"]["roles"]]
                if content["document"].get("fixtureIdentity"):
                    identities.append(content["document"]["fixtureIdentity"])
                adapters = await self.registry.freeze(self.session, scope, identities)
                validate_browser_sso_scope(doc, adapters)
                for adapter in adapters:
                    auth_adapters[adapter["versionId"]] = adapter
            for dependency_id, expected_kind in asset_references(content):
                try:
                    dependency = await repo.version(dependency_id)
                except Problem:
                    raise Problem(
                        422,
                        "INVALID_REFERENCE",
                        "Referenced published version is not available in this Workspace",
                    ) from None
                if (
                    dependency.kind != expected_kind
                    or document_hash(dependency.document_json) != dependency.sha256
                ):
                    raise Problem(
                        422,
                        "INVALID_REFERENCE",
                        "Referenced version kind or integrity does not match",
                    )
                await visit(dependency.id, dependency.resource_id, dependency.document_json)
            assets[version_id] = asset
            visiting.remove(version_id)

        await visit(root_id, resource.id, draft.document_json)
        entries = (
            [root_id]
            if resource.kind == "CASE"
            else (
                sorted({c["versionId"] for c in draft.document_json["document"]["cases"]})
                if resource.kind == "SUITE"
                else []
            )
        )
        snapshot = {
            "schemaVersion": "1.0",
            "workspaceId": scope.workspace_id,
            "sourceHash": "0" * 64,
            "engineVersion": self.engine_version,
            "entryCaseVersionIds": entries,
            "assets": [assets[k] for k in sorted(assets)],
            "validationTarget": {
                "resourceId": resource.id,
                "versionId": root_id,
                "revision": draft.revision,
            },
        }
        if auth_adapters:
            snapshot["authAdapters"] = [auth_adapters[key] for key in sorted(auth_adapters)]
        snapshot["sourceHash"] = asset_source_hash(snapshot)
        if len(canonical_bytes(snapshot)) > SNAPSHOT_LIMIT:
            raise Problem(413, "SNAPSHOT_TOO_LARGE", "Dependency snapshot exceeds 16 MiB")
        return snapshot

    async def preview(self, scope: WorkspaceScope, resource_id: str) -> dict[str, Any]:
        """生成校验预览信息而不投递 Job，供编辑器即时反馈，ResourceService.preview 遵守本文件边界，失败返回稳定
        Problem。
        preview 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        await WorkspaceRepository(self.session, scope).authorize(self.user)
        repo = ResourceRepository(self.session, scope)
        resource, draft = await repo.resource(resource_id), await repo.draft(resource_id)
        snapshot = await self.snapshot(scope, resource, draft)
        return {
            "resourceId": resource_id,
            "revision": draft.revision,
            "candidateVersionId": snapshot["validationTarget"]["versionId"],
            "documentHash": document_hash(draft.document_json),
            "sourceHash": snapshot["sourceHash"],
            "engineVersion": self.engine_version,
        }

    async def validate(
        self, scope: WorkspaceScope, resource_id: str, revision: int, source_hash: str
    ) -> dict[str, Any]:
        """投递 VALIDATE Job，幂等键绑定资源修订与引擎版本，ResourceService.validate 遵守本文件边界。
        validate 实现于 apps/srv/src/veriq_server/services/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        resource = await self.editable(scope, resource_id)
        repo = ResourceRepository(self.session, scope)
        draft = await repo.draft(resource_id)
        self.require_revision(draft, revision)
        snapshot = await self.snapshot(scope, resource, draft)
        if source_hash != snapshot["sourceHash"]:
            raise Problem(
                409, "STALE_SOURCE_HASH", "Validation source changed; refresh validation preview"
            )
        key = document_hash(
            {"resourceId": resource_id, "revision": revision, "sourceHash": source_hash}
        )
        existing = (
            await self.session.execute(
                select(Job).where(
                    Job.workspace_id == scope.workspace_id,
                    Job.has_validation_key.is_(True),
                    Job.validation_key_value == key,
                )
            )
        ).scalar_one_or_none()
        if existing:
            if not _validation_can_retry(existing, resource_id):
                return job_dto(existing)
            # 在安装锁内转交同一修订的幂等键，旧作业和依赖仍引用原有失败记录，并发重试会读取新作业。
            existing.validation_key = None
            await self.session.flush()
        job_id = str(uuid4())
        snapshot_hash = await repo.store(canonical_bytes(snapshot))
        from .connected_datasets import http_capabilities, project_source

        projected = project_source(snapshot)
        manifest = {
            "schemaVersion": "1.0",
            "workspaceId": scope.workspace_id,
            "jobId": job_id,
            "snapshotSha256": await repo.store(canonical_bytes(projected)),
            "engineVersion": self.engine_version,
            "kind": "VALIDATE",
            "resourceId": resource_id,
            "revision": revision,
            "sourceHash": source_hash,
        }
        manifest_hash = await repo.store(canonical_bytes(manifest))
        job = Job(
            id=job_id,
            workspace_id=scope.workspace_id,
            kind="VALIDATE",
            subject_id=resource_id,
            state="QUEUED",
            snapshot_hash=snapshot_hash,
            manifest_hash=manifest_hash,
            validation_key=key,
            required_capabilities={
                "engineVersion": self.engine_version,
                "compileAssets": True,
                **({"connectedDatasets": "2.0"} if projected is not snapshot else {}),
                **http_capabilities(snapshot),
            },
            created_by=self.user.id,
            created_at=now(),
        )
        await queue_validation(self.session, job)
        audit(
            self.session,
            "resource.validation_queued",
            self.user.id,
            resource_id,
            workspace_id=scope.workspace_id,
        )
        await self.record_draft_form(draft, "resource.validation_queued")
        return job_dto(job)
