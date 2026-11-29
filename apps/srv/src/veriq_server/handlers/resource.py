from collections.abc import Sequence, AsyncIterator
from contextlib import asynccontextmanager
from typing import Any
import hmac
import re
from sqlalchemy.dialects.mysql import CHAR
from sqlalchemy import func, literal, or_, and_, select
from sqlalchemy.ext.asyncio import AsyncSession
from ..auth.authorization import Permission, WorkspaceScope
from ..contracts import canonical_bytes
from ..services.table_query import TableQueryService
from ..datasets.bindings import authorize_dataset
from ..datasets.policy import DatasetBinding
from ..datasets.request import fetch_rows, masked_preview, verify_signature
from ..db import Resource, ResourceVersion, ResourceDependency, ValidationReceipt, Attempt, User
from ..pagination import Page, enums, identifier_filter, text_filter
from ..repositories.resource import ResourceRepository
from ..service import Problem, audit, lock_installation
from ..services.agent_form_receipts import FORM_ORIGIN_HEADER
from ..services.compilation_provenance import validation_origin_matches
from ..services.workspace import WorkspaceRepository
from ..services.resource import (
    DATASET_DOCUMENT_LIMIT,
    DOCUMENT_LIMIT,
    ResourceService,
    resource_dto,
    draft_dto,
    version_dto,
    job_dto,
)
from ..services.publish import PublishService, receipt_dto
from .base import API

_RESOURCE_BODY_LIMIT = DOCUMENT_LIMIT + 4096
DATASET_WRITE_BODY_LIMIT = DATASET_DOCUMENT_LIMIT + 4096
DATASET_WRITE_ACTIONS = frozenset({("resources", "POST"), ("draft", "PUT")})


async def _resource_list_items(
    repo: ResourceRepository, shown: Sequence[Resource], *, dataset_summary: bool
) -> list[dict[str, Any]]:
    """只为数据集目录的实际返回行组装草稿摘要，通用资源列表、依赖方列表和分页探测行不读取草稿。"""
    items = [resource_dto(row) for row in shown]
    if dataset_summary:
        summaries = await repo.dataset_summaries([row.id for row in shown])
        for item in items:
            if item["id"] in summaries:
                item["datasetSummary"] = summaries[item["id"]]
    return items


class ResourceAPI(API):
    """工作区资源生命周期 HTTP 面：草稿读写、校验、发布、版本与依赖方查询以及编译产物下载；发布依赖校验回执，
    禁止跳过验证直接升版本。ResourceAPI 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    async def prepare(self) -> None:
        """仅为创建和写草稿预留数据集包络的空间，随后依据已验证的正文种类收紧普通资源限额，其他动作保持原约束。"""
        if (self.action, self.request.method) in DATASET_WRITE_ACTIONS:
            self.body_limit = DATASET_WRITE_BODY_LIMIT
        elif self.action in {"resources", "draft", "http-preview"}:
            self.body_limit = _RESOURCE_BODY_LIMIT
        await super().prepare()
        allowed = {
            "dataset-copies": {"GET", "POST"},
            "http-preview": {"POST"},
            "resources": {"GET", "POST"},
            "resource": {"GET", "PATCH"},
            "draft": {"GET", "PUT"},
            "validation-preview": {"GET"},
            "validate": {"POST"},
            "publish": {"POST"},
            "versions": {"GET"},
            "version": {"GET"},
            "dependents": {"GET"},
            "job": {"GET"},
            "validation-receipt": {"GET"},
            "compiled-source": {"GET"},
            "compiled-files": {"GET"},
        }
        if self.request.method not in allowed[self.action]:
            raise Problem(405, "METHOD_NOT_ALLOWED", "Method not allowed")

    def _resource_write_body(self, schema: str) -> dict[str, Any]:
        """普通包络超限时仅允许契约校验通过且明确声明为数据集的请求继续，持久化资源的种类仍由领域服务核对。"""
        if len(self.request.body) <= _RESOURCE_BODY_LIMIT:
            return self.body(schema)
        try:
            data = self.body(schema)
        except Problem:
            raise Problem(413, "BODY_TOO_LARGE", "Request body exceeds operation limit") from None
        if data["content"]["kind"] != "DATASET" or data.get("kind", "DATASET") != "DATASET":
            raise Problem(413, "BODY_TOO_LARGE", "Request body exceeds operation limit")
        return data

    def service(self, session: Any, user: Any, publish: bool = False) -> ResourceService:
        """按需构造 ResourceService 或 PublishService，并注入可选身份引用注册表；publish=True 时切换到 PublishService
        实现。
        service 实现于 apps/srv/src/veriq_server/handlers/resource.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        cls = PublishService if publish else ResourceService
        return cls(
            session,
            user,
            self.application.settings.get("identity_reference_registry"),
            engine_version=self.config.validation_engine_version,
            settings=self.config,
            form_origin=self.request.headers.get(FORM_ORIGIN_HEADER),
        )

    async def get(
        self, workspace_id: str, resource_id: str | None = None, version_id: str | None = None
    ) -> None:
        """GET 分发资源元数据、草稿、预览、版本、依赖方、作业、校验回执与编译源；compiled-source 以沙箱 CSP 输出纯文本，
        防脚本执行。get 必须坚持 Workspace 归属与成员授权，

        嵌套资源引用不得跨空间隐式放行。
        """
        scope = WorkspaceScope(workspace_id)
        async with self.db.page_sessions() as s:
            user, _ = await self.identity(s)
            if self.action == "dataset-copies":
                source = identifier_filter(self, "sourceWorkspaceId")
                if source is None:
                    raise Problem(400, "INVALID_FILTER", "sourceWorkspaceId is required")
                repo = await self.service(s, user).dataset_copy_source(scope, source)
                page = Page.read(self)
                self.respond(await repo.dataset_versions(page))
                return
            await WorkspaceRepository(s, scope).authorize(user)
            repo = ResourceRepository(s, scope)
            if self.action in {"job", "validation-receipt"}:
                assert resource_id
                job = await repo.job(resource_id)
                if self.action == "job":
                    dto = job_dto(job)
                    facts = {}
                    # 服务端失败事实只能来自已经关闭的编译租约，旧设备事实仍由工作区及作业归属检查决定可见性。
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
                        attempt = await s.get(Attempt, job.active_attempt_id)
                        # 仅当 Attempt 仍属本 Workspace/作业时才投影诊断，防止串租户事实。
                        if (
                            attempt
                            and attempt.workspace_id == workspace_id
                            and attempt.job_id == job.id
                        ):
                            facts = attempt.facts
                    code = facts.get("errorCode")
                    if isinstance(code, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,79}", code):
                        dto["errorCode"] = code
                    if facts.get("diagnostics"):
                        dto["diagnostics"] = facts["diagnostics"]
                    self.respond(dto)
                    return
                receipt = (
                    await s.execute(
                        select(ValidationReceipt).where(
                            ValidationReceipt.workspace_id == workspace_id,
                            ValidationReceipt.job_id == job.id,
                        )
                    )
                ).scalar_one_or_none()
                if receipt is None or not validation_origin_matches(job, receipt):
                    raise Problem(
                        409,
                        "VALIDATION_RECEIPT_UNAVAILABLE",
                        "No successful validation receipt is available",
                    )
                self.respond(receipt_dto(receipt))
                return
            if self.action in {"compiled-source", "compiled-files"}:
                from ..services.resource_source import compiled_source

                assert resource_id and version_id
                metadata, content = await compiled_source(
                    repo,
                    resource_id,
                    version_id,
                    (
                        self.get_query_argument("path", None)
                        if self.action == "compiled-source"
                        else None
                    ),
                )
                self.set_header("Cache-Control", "private, no-store")
                self.set_header("X-Content-Type-Options", "nosniff")
                self.set_header("Content-Security-Policy", "default-src 'none'; sandbox")
                if self.action == "compiled-files":
                    # 清单是已校验的不可变制品；仅在该制品内筛选许可路径，原文件内容仍须另行按路径选择。
                    page = Page.read(self)
                    exact = text_filter(self, "exactPath", maximum=512)
                    matches = sorted(
                        (
                            file
                            for file in metadata["files"]
                            if (exact is None or file["path"] == exact)
                            and page.q.lower() in file["path"].lower()
                        ),
                        key=lambda file: file["path"],
                    )
                    offset = (page.page - 1) * page.size
                    self.respond(
                        {
                            **page.result(matches[offset : offset + page.size], len(matches)),
                            "descriptorSha256": metadata["descriptorSha256"],
                        }
                    )
                elif content is None:
                    self.respond(metadata)
                else:
                    self.set_header("Content-Type", "text/plain; charset=utf-8")
                    self.finish(content)
                return
            resource = await repo.resource(resource_id) if resource_id else None
            if self.action == "resource":
                assert resource
                self.respond(resource_dto(resource))
                return
            if self.action == "draft":
                assert resource_id
                self.respond(draft_dto(await repo.draft(resource_id)))
                return
            if self.action == "validation-preview":
                assert resource_id
                self.respond(await self.service(s, user).preview(scope, resource_id))
                return
            if self.action == "version":
                assert version_id
                version = await repo.version(version_id)
                if version.resource_id != resource_id:
                    raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
                self.respond(version_dto(version))
                return
            kinds = {
                "CASE",
                "ELEMENT_CATALOG",
                "ASSERTION_TEMPLATE",
                "DATASET",
                "FLOW",
                "FIXTURE",
                "SUITE",
                "ENVIRONMENT",
            }
            statuses = {"DRAFT", "PUBLISHED", "ARCHIVED"}
            page = Page.read(self)
            if self.action == "versions":
                query_v = select(ResourceVersion).where(
                    ResourceVersion.workspace_id == workspace_id,
                    ResourceVersion.resource_id == resource_id,
                )
                versions, total = await page.rows(
                    s,
                    query_v.order_by(ResourceVersion.version_no),
                    ResourceVersion.id,
                    ResourceVersion.version_no,
                )
                self.respond(page.result([version_dto(v) for (v,) in versions], total))
                return
            query = select(Resource).where(Resource.workspace_id == workspace_id)
            if self.action == "dependents":
                targets = select(ResourceVersion.id).where(
                    ResourceVersion.workspace_id == workspace_id,
                    ResourceVersion.resource_id == resource_id,
                )
                dependents = (
                    select(ResourceVersion.resource_id)
                    .join(
                        ResourceDependency,
                        and_(
                            ResourceDependency.version_id == ResourceVersion.id,
                            ResourceDependency.workspace_id == ResourceVersion.workspace_id,
                        ),
                    )
                    .where(
                        ResourceVersion.workspace_id == workspace_id,
                        ResourceDependency.dependency_version_id.in_(targets),
                    )
                )
                query = query.where(Resource.id.in_(dependents))
            selected_kinds: list[str] = []
            if self.action == "resources":
                if (key := text_filter(self, "key", key=True)) is not None:
                    query = query.where(Resource.key == key)
                selected_kinds = enums(self, "kind", kinds)
                selected_status = enums(self, "status", statuses)
                excluded_kinds = enums(self, "excludeKind", kinds, multiple=True)
                excluded_status = enums(self, "excludeStatus", statuses)
                if selected_kinds:
                    query = query.where(Resource.kind.in_(selected_kinds))
                if excluded_kinds:
                    query = query.where(Resource.kind.not_in(excluded_kinds))
                if selected_status:
                    query = query.where(Resource.status.in_(selected_status))
                if excluded_status:
                    query = query.where(Resource.status.not_in(excluded_status))
            if page.q:
                # 同一 Unicode 排序规则处理查询与名称；ASCII 资源键先转换字符集，通配符按字面量匹配。
                text = page.q.replace("/", "//").replace("%", "/%").replace("_", "/_")
                collation = "utf8mb4_0900_as_cs"
                pattern = func.lower(literal(f"%{text}%").collate(collation))
                query = query.where(
                    or_(
                        func.lower(
                            Resource.key.cast(CHAR(charset="utf8mb4")).collate(collation)
                        ).like(pattern, escape="/"),
                        func.lower(Resource.name.collate(collation)).like(pattern, escape="/"),
                    )
                )
            rows, total = await page.rows(s, query.order_by(Resource.key, Resource.id))
            self.respond(
                page.result(
                    await _resource_list_items(
                        repo,
                        [row for (row,) in rows],
                        dataset_summary=self.action == "resources"
                        and selected_kinds == ["DATASET"],
                    ),
                    total,
                )
            )

    @asynccontextmanager
    async def _preview_binding(
        self,
        scope: WorkspaceScope,
        resource_id: str,
        doc: dict[str, Any],
        *,
        resolve: bool = False,
        delivered: bool = False,
    ) -> AsyncIterator[tuple[AsyncSession, User, DatasetBinding]]:
        """在一次事务内验证资源编辑权和部署凭证绑定并读写样本，出站调用只在已经退出该事务后执行。"""
        async with self.db.sessions.begin() as session:
            user, _ = await self.identity(session)
            resource = await self.service(session, user).editable(scope, resource_id)
            if resource.kind != "DATASET":
                raise Problem(422, "DATASET_UNAVAILABLE", "Dataset cannot be previewed")
            result = await authorize_dataset(
                session,
                self.config,
                scope.workspace_id,
                user.id,
                doc["source"].get("environmentVersionId"),
                doc,
                resolve=resolve,
            )
            if delivered:
                audit(
                    session,
                    "dataset.http.previewed",
                    user.id,
                    resource_id,
                    workspace_id=scope.workspace_id,
                )
            yield session, user, result

    async def post(self, workspace_id: str, resource_id: str | None = None) -> None:
        """POST 创建资源、异步启动校验（202）或在校验回执通过后发布不可变版本；validate 返回 202 表示作业已入队，
        不是已通过。post 必须坚持 Workspace 归属与成员授权，

        嵌套资源引用不得跨空间隐式放行。
        """
        data = (
            self._resource_write_body("ResourceCreate")
            if self.action == "resources"
            else self.body(
                {
                    "dataset-copies": "DatasetCopyRequest",
                    "http-preview": "HttpDatasetPreviewRequest",
                    "validate": "ValidationRequest",
                    "publish": "PublishRequest",
                }[self.action]
            )
        )
        scope = WorkspaceScope(workspace_id)
        if self.action == "http-preview":
            assert resource_id
            doc = data["document"]
            sample = data.get("samplePage")
            binding = hmac.digest(
                self.config.signing_key.get_secret_value().encode(),
                canonical_bytes([resource_id, doc, data["arguments"]]),
                "sha256",
            ).hex()
            if sample is not None and "id" in sample:
                async with self._preview_binding(scope, resource_id, doc) as (
                    session,
                    user,
                    _binding,
                ):
                    page = Page(
                        sample.get("page", 1), sample.get("size", 25), sample.get("q", "").strip()
                    )
                    output = await TableQueryService(session, user, scope).query(
                        sample["id"], sample["revision"], page, sample_binding=binding
                    )
                self.set_header("Cache-Control", "no-store")
                self.respond(output)
                return
            async with self._preview_binding(scope, resource_id, doc, resolve=True) as (
                _session,
                _actor,
                authorized,
            ):
                config, secret = authorized
            if "verifySignature" in data:
                output = verify_signature(
                    config, data["arguments"], secret, data["verifySignature"]
                )
            else:

                async def recheck() -> None:
                    async with self._preview_binding(scope, resource_id, doc):
                        pass

                output = masked_preview(
                    await fetch_rows(config, data["arguments"], secret, recheck=recheck)
                )
            async with self._preview_binding(scope, resource_id, doc, delivered=True) as (
                session,
                user,
                _binding,
            ):
                if sample is not None:
                    assert isinstance(output["sample"], list)
                    context = await TableQueryService(session, user, scope).register_sample(
                        binding, output["sample"]
                    )
                    output = {"rowCount": output["rowCount"], "context": context}
            if sample is not None:
                self.application.settings["table_query_sweeper"].start()
            self.set_header("Cache-Control", "no-store")
            self.respond(output)
            return
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            service = self.service(s, user)
            if self.action == "resources":
                result = await service.create(scope, data)
            elif self.action == "dataset-copies":
                result = await service.copy_dataset(scope, data)
            elif self.action == "validate":
                assert resource_id
                result = await service.validate(
                    scope, resource_id, data["revision"], data["sourceHash"]
                )
            else:
                assert resource_id
                publish_service = self.service(s, user, publish=True)
                assert isinstance(publish_service, PublishService)
                result = await publish_service.publish(
                    scope, resource_id, data["revision"], data["validationReceiptId"]
                )
        self.respond(result, 202 if self.action == "validate" else 201)

    async def put(self, workspace_id: str, resource_id: str) -> None:
        """PUT draft：在安装锁下按 revision 乐观并发写入草稿内容；revision 不匹配时由服务层映射并发冲突。put 必须坚持
        Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
        """
        data = self._resource_write_body("DraftWrite")
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            result = await self.service(s, user).update_draft(
                WorkspaceScope(workspace_id), resource_id, data["revision"], data["content"]
            )
        self.respond(result)

    async def patch(self, workspace_id: str, resource_id: str) -> None:
        """PATCH 更新显示名与归档态；要求 EDIT 写权限并按资源 kind 再授权；归档态根据是否已有 latest_version_id 回退
        PUBLISHED/DRAFT。
        patch 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
        """
        data = self.body("ResourceUpdate")
        scope = WorkspaceScope(workspace_id)
        async with self.db.sessions.begin() as s:
            await lock_installation(s)
            user, _ = await self.identity(s)
            await WorkspaceRepository(s, scope).authorize(user, Permission.EDIT, write=True)
            resource = await ResourceRepository(s, scope).resource(resource_id)
            service = self.service(s, user)
            await service.authorize(scope, resource.kind)
            previous = (resource.name, resource.status)
            resource.name = data["name"]
            if "archived" in data:
                if data["archived"]:
                    resource.status = "ARCHIVED"
                else:
                    resource.status = "PUBLISHED" if resource.latest_version_id else "DRAFT"
            audit(s, "resource.updated", user.id, resource.id, workspace_id=workspace_id)
            if service.form_origin is not None and previous != (resource.name, resource.status):
                draft = await ResourceRepository(s, scope).draft(resource.id)
                await service.record_draft_form(draft, "resource.updated")
            result = resource_dto(resource)
        self.respond(result)
