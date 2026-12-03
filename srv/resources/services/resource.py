"""资源领域服务：创建资源与草稿、乐观修订更新、校验预览与 VALIDATE 任务投递，身份引用经注册表冻结，
本文件注释描述专属不变量。check_document 按 kind 跑契约；snapshot 冻结依赖与身份；发布由

PublishService 接续。所有突变要求 Workspace 编辑权限并持安装护栏至提交。
"""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
from typing import TYPE_CHECKING, Any, Protocol
from uuid import NAMESPACE_URL, uuid5


from srv.core.contracts import canonical_bytes, asset_source_hash, validate_schema
from srv.credentials.registry import validate_browser_sso_scope
from srv.resources.datasets.connection import literal_header
from srv.resources.datasets.policy import scoped_connection
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.services.compilation_provenance import validation_business_id
from srv.resources.services.snapshots import case_step_lists

if TYPE_CHECKING:
    from srv.execution.models import JobRow
    from srv.resources.models import ResourceDraftRow

ENGINE_VERSION = "0.1.0"
DOCUMENT_LIMIT = 2 * 1024 * 1024
DATASET_DOCUMENT_LIMIT = 10 * 1024 * 1024
RESOURCE_BODY_LIMIT = DOCUMENT_LIMIT + 4096
DATASET_WRITE_BODY_LIMIT = DATASET_DOCUMENT_LIMIT + 4096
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


def validation_can_retry(job: JobRow, resource_id: str) -> bool:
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


def document_hash(content: dict[str, Any]) -> str:
    """对资源文档做规范哈希，供草稿修订与校验键比对使用，document_hash 遵守本文件边界，失败返回稳定 Problem。"""
    return sha256(canonical_bytes(content)).hexdigest()


def _forbidden_header() -> Problem:
    """草稿写入与结构校验共用不含头名或值的诊断，避免通过保存失败回显用户凭证或部署方的认证配置。"""
    return Problem(
        422, "DATASET_HEADER_FORBIDDEN", "Authentication headers must use a credential binding"
    )


def read_resource_write(size: int, read: Callable[[], dict[str, Any]]) -> dict[str, Any]:
    """超出普通包络时，只接受契约通过且声明为数据集的写入。"""
    if size <= RESOURCE_BODY_LIMIT:
        return read()
    try:
        data = read()
    except Problem:
        raise Problem(413, "BODY_TOO_LARGE", "Request body exceeds operation limit") from None
    if data["content"]["kind"] != "DATASET" or data.get("kind", "DATASET") != "DATASET":
        raise Problem(413, "BODY_TOO_LARGE", "Request body exceeds operation limit")
    return data


def check_draft_document(
    workspace_id: str, user_id: str, kind: str, content: dict[str, Any], config: Settings | None
) -> None:
    """入库前校验文档和当前连接绑定，拒绝在请求头中持久化认证资料。"""
    check_document(kind, content)
    source = content["document"].get("source", {}) if kind == "DATASET" else {}
    if source.get("kind") == "HTTP" and source["headers"] and source["connectionRef"]:
        target = scoped_connection(
            config.dataset_connections if config else {},
            workspace_id,
            user_id,
            source["environmentVersionId"],
            source["connectionRef"],
        )
        if any(header.lower() == target.signature_header.lower() for header in source["headers"]):
            raise _forbidden_header()


def check_document(kind: str, content: dict[str, Any]) -> None:
    """按资源 kind 选择契约校验文档，失败抛出带问题列表的 Problem，check_document 遵守本文件边界。"""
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
    """提取依赖资源引用，供快照解析同一工作区的版本。"""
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








def job_dto(row: JobRow) -> dict[str, Any]:
    """导出校验或任务 Job 的对外字段与当前状态，job_dto 遵守本文件边界，失败返回稳定 Problem，并在事务提交前完成全部不变
    量检查。
    """
    result = {
        "id": validation_business_id(row),
        "workspaceId": row.workspace_id,
        "kind": row.kind,
        "state": row.state,
    }
    if row.active_attempt_id:
        result["activeAttemptId"] = row.active_attempt_id
    if row.outcome:
        result["outcome"] = row.outcome
    if row.wait_reason:
        result["waitReason"] = row.wait_reason
    return result


def job_detail_dto(job: JobRow, attempt_facts: dict[str, Any] | None) -> dict[str, Any]:
    """调用方已按尝试及作业范围读取事实，投影公开诊断并过滤其他字段。"""
    result = job_dto(job)
    facts = attempt_facts or {}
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
    code = facts.get("errorCode")
    if isinstance(code, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,79}", code):
        result["errorCode"] = code
    if facts.get("diagnostics"):
        result["diagnostics"] = facts["diagnostics"]
    return result


def dataset_copy_document(document: dict[str, Any]) -> dict[str, Any]:
    """冻结复制正文并清除只能由源工作区解释的连接和凭据引用。"""
    content = deepcopy(document)
    source = content["document"].get("source", {})
    if source.get("kind") == "HTTP":
        source.update(connectionRef=None, environmentVersionId=None)
        if source["auth"]["kind"] != "NONE":
            source["auth"].update(secretRef=None, secretVersionId=None)
    return content


@dataclass(frozen=True)
class SnapshotTarget:
    """指定需要冻结的草稿及其工作区。"""

    workspace_id: str
    resource_id: str
    kind: str
    revision: int
    content: dict[str, Any]


class SnapshotDependency(Protocol):
    """发布快照需要的不可变资源字段。"""

    resource_id: str
    kind: str
    document_json: dict[str, Any]
    sha256: str


async def validation_snapshot(
    target: SnapshotTarget,
    engine_version: str,
    *,
    published_version: Callable[[str], Awaitable[SnapshotDependency]],
    verify_dataset: Callable[[dict[str, Any]], Awaitable[None]],
    freeze_identities: Callable[[list[dict[str, Any]]], Awaitable[list[dict[str, Any]]]],
) -> dict[str, Any]:
    """按稳定顺序冻结草稿、已发布依赖和身份引用，返回经限额校验的编译输入。"""
    check_document(target.kind, target.content)
    root_id = str(
        uuid5(
            NAMESPACE_URL,
            f"veriq:{target.workspace_id}:{target.resource_id}:{target.revision}:{document_hash(target.content)}",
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
            await verify_dataset(doc)
        if content["kind"] == "ENVIRONMENT":
            identities = [*content["document"]["roles"]]
            if content["document"].get("fixtureIdentity"):
                identities.append(content["document"]["fixtureIdentity"])
            adapters = await freeze_identities(identities)
            validate_browser_sso_scope(doc, adapters)
            for adapter in adapters:
                auth_adapters[adapter["versionId"]] = adapter
        for dependency_id, expected_kind in asset_references(content):
            try:
                dependency = await published_version(dependency_id)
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
            await visit(dependency_id, dependency.resource_id, dependency.document_json)
        assets[version_id] = asset
        visiting.remove(version_id)

    await visit(root_id, target.resource_id, target.content)
    entries = (
        [root_id]
        if target.kind == "CASE"
        else (
            sorted({c["versionId"] for c in target.content["document"]["cases"]})
            if target.kind == "SUITE"
            else []
        )
    )
    snapshot = {
        "schemaVersion": "1.0",
        "workspaceId": target.workspace_id,
        "sourceHash": "0" * 64,
        "engineVersion": engine_version,
        "entryCaseVersionIds": entries,
        "assets": [assets[k] for k in sorted(assets)],
        "validationTarget": {
            "resourceId": target.resource_id,
            "versionId": root_id,
            "revision": target.revision,
        },
    }
    if auth_adapters:
        snapshot["authAdapters"] = [auth_adapters[key] for key in sorted(auth_adapters)]
    snapshot["sourceHash"] = asset_source_hash(snapshot)
    if len(canonical_bytes(snapshot)) > SNAPSHOT_LIMIT:
        raise Problem(413, "SNAPSHOT_TOO_LARGE", "Dependency snapshot exceeds 16 MiB")
    return snapshot


def require_draft_revision(draft: ResourceDraftRow, revision: int) -> None:
    """断言草稿 revision 匹配请求，防止丢失更新写入，使编辑器和自动化确认使用同一冲突判断。"""
    if draft.revision != revision:
        raise Problem(409, "STALE_REVISION", "Draft revision changed; reload the draft")
