"""RunService 在 Workspace 内创建幂等 Run、展开用例执行为 TEST Job，并处理取消；预算默认三十分钟。create
绑定已发布或冻结草稿用例版本；idempotency_key 冲突复用既有 Run。

cancel 对未启动重试立即收尾并保留既有失败语义。
"""

from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from dataclasses import asdict, dataclass
from hashlib import sha256
from typing import Any, TYPE_CHECKING
from uuid import uuid4
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from ..auth.authorization import Permission, WorkspaceScope
from ..contracts import _schema, canonical_bytes, validate_schema, asset_source_hash
from ..credentials.registry import IdentityRegistry, uses_browser_sso, validate_browser_sso_scope
from ..db import Run, CaseExecution, Job, User, ResourceVersion, Attempt, ValidationReceipt
from ..pagination import Page
from ..repositories.resource import ResourceRepository
from ..service import Problem, now, stamp
from .compilation_provenance import validation_origin_matches
from .connected_datasets import http_capabilities, project_execution, revalidate_bundle
from .runtime import RuntimeService
from .workspace import WorkspaceRepository
from .snapshots import (
    dataset_matrix_rows,
    execution_data_row,
    selected_dataset_rows,
    validate_initial_variables,
)
from .results import aggregate
from .execution_principal import ServicePrincipal
from .notification_events import record_run_transition

if TYPE_CHECKING:
    from ..control_orm import RunRow


def run_dto(run: Run) -> dict[str, Any]:
    """以业务标识导出运行状态和时间。"""
    return run_representation(run.id, run)


def run_representation(run_id: str, run: Run | RunRow) -> dict[str, Any]:
    """列表、详情和报告复用运行状态与日期的序列化。"""
    return {
        "id": run_id,
        "workspaceId": run.workspace_id,
        "source": run.source,
        "triggerKind": run.trigger_kind,
        "state": run.state,
        "snapshotHash": run.snapshot_hash,
        "createdAt": stamp(run.created_at),
        **({"outcome": run.outcome} if run.outcome else {}),
        **({"reasonCode": run.reason_code} if run.reason_code else {}),
    }


OUTCOMES: set[str] = set(_schema()["$defs"]["Outcome"]["enum"])
RUN_ORDERS = {"ID_ASC", "CREATED_DESC"}
RUN_SOURCE_LABELS = {
    "MANAGED_CLOUD": "受管云端 Managed cloud",
    "CONNECTED_LOCAL": "联网本地 Connected local",
    "OFFLINE_IMPORT": "离线导入 Offline import",
}
RUN_STATE_LABELS = {
    "QUEUED": "排队中",
    "RUNNING": "运行中",
    "CANCEL_REQUESTED": "已请求取消 Cancellation requested",
    "FINISHED": "已结束",
}
RUN_OUTCOME_LABELS = {
    "PASSED": "通过",
    "FAILED": "失败",
    "ERROR": "错误",
    "UNSTABLE": "不稳定",
    "CANCELLED": "已取消",
    "INCOMPLETE": "未完成",
    "SKIPPED": "已跳过",
}
PENDING_RUN_LABEL = "待定 Pending"


async def list_runs(
    session: AsyncSession,
    workspace_id: str,
    page: Page,
    *,
    order: str,
    outcome: str | None = None,
) -> dict[str, Any]:
    """将结果和搜索条件限制在调用方已授权的工作区，以运行标识稳定排序或打破时间并列，再计数和分页。"""
    query = select(Run).where(Run.workspace_id == workspace_id)
    if outcome is not None:
        query = query.where(Run.outcome == outcome)
    ordering = (Run.created_at.desc(), Run.id.desc()) if order == "CREATED_DESC" else (Run.id,)
    rows, total = await page.rows(
        session,
        query.order_by(*ordering),
        Run.id,
        Run.source,
        Run.state,
        Run.outcome,
        case(RUN_SOURCE_LABELS, value=Run.source),
        case(RUN_STATE_LABELS, value=Run.state),
        case(
            RUN_OUTCOME_LABELS,
            value=Run.outcome,
            else_=PENDING_RUN_LABEL,
        ),
    )
    return page.result([run_dto(r) for (r,) in rows], total)


async def cancel_queued_job(session: AsyncSession, job: Job) -> None:
    """把已结束尝试的结果与当前取消一起归约，使待重试用例保留既有失败，并使首次排队的用例归为取消。"""
    history = await session.scalars(
        select(Attempt.outcome).where(Attempt.job_id == job.id, Attempt.phase == "FINISHED")
    )
    outcome = aggregate([*(result or "INCOMPLETE" for result in history), "CANCELLED"])
    job.state, job.outcome = "FINISHED", outcome
    execution = await session.get(CaseExecution, job.case_execution_id)
    if execution:
        execution.state, execution.outcome = "FINISHED", outcome


def selected_axes(
    variant: dict[str, Any], default_role: str, selection: dict[str, Any]
) -> tuple[list[str], list[str]]:
    """按单个套件条目的覆盖或用例默认值筛选角色及浏览器，准入计数、真实展开和对话预览使用同一匹配语义。"""
    roles = [r for r in variant.get("roleKeys", [default_role]) if r in selection["roleKeys"]]
    browsers = [
        b for b in variant.get("browsers", selection["browsers"]) if b in selection["browsers"]
    ]
    return roles, browsers


@dataclass(frozen=True)
class FrozenValidation:
    """矩阵只需要验证任务标识及其冻结源地址。"""

    id: str
    snapshot_hash: str


@dataclass(frozen=True)
class _MatrixSource:
    """同一冻结来源的套件条目共享资产索引、验证任务及编译产物；来源序号保留原始请求顺序。"""

    selection_index: int
    snapshot: dict[str, Any]
    assets: dict[str, dict[str, Any]]
    validation: Job | FrozenValidation
    bundle_hash: str | None


@dataclass(frozen=True)
class _CaseAxes:
    """保留套件内原始位置及行、角色、浏览器的顺序；没有矩阵数据集的用例以单个空行参与展开。"""

    ordinal: int
    case_id: str
    dataset_id: str | None
    rows: Sequence[dict[str, Any] | None]
    roles: list[str]
    browsers: list[str]


def _case_axes(
    root: dict[str, Any],
    assets: dict[str, dict[str, Any]],
    data: dict[str, Any],
    selected_rows: list[dict[str, Any]] | None,
) -> Iterator[_CaseAxes]:
    """套件条目的数据集优先于用例默认值；调试请求选中的行已经按冻结数据集中的原始顺序排列。"""
    variants = (
        root["document"]["cases"] if root["kind"] == "SUITE" else [{"versionId": root["versionId"]}]
    )
    for ordinal, variant in enumerate(variants):
        case_id = variant["versionId"]
        document = assets[case_id]["document"]
        dataset_id = variant.get("datasetVersionId", document.get("datasetVersionId"))
        rows: Sequence[dict[str, Any] | None]
        if selected_rows is not None:
            rows = selected_rows
        elif dataset_id:
            rows = dataset_matrix_rows(assets[dataset_id]["document"])
        else:
            rows = (None,)
        roles, browsers = selected_axes(variant, document["roleKey"], data)
        yield _CaseAxes(ordinal, case_id, dataset_id, rows, roles, browsers)


def _admit_matrix(
    selections: Sequence[tuple[dict[str, Any], dict[str, Any], Job | FrozenValidation, str | None]],
    data: dict[str, Any],
    selected_rows: list[dict[str, Any]] | None,
) -> list[tuple[_MatrixSource, _CaseAxes]]:
    """先核算完整运行的千条上限，随后用同一批冻结维度创建执行，避免准入与实际展开不一致。"""
    entries = []
    cardinality = 0
    for index, (root, snapshot, validation, bundle_hash) in enumerate(selections):
        assets = {asset["versionId"]: asset for asset in snapshot["assets"]}
        source = _MatrixSource(index, snapshot, assets, validation, bundle_hash)
        for axes in _case_axes(root, assets, data, selected_rows):
            # 按角色、浏览器和行数累计笛卡尔积的大小，超限时尚未保存 Run 或任何执行快照。
            cardinality += len(axes.rows) * len(axes.roles) * len(axes.browsers)
            if cardinality > 1000:
                raise Problem(413, "MATRIX_LIMIT", "Run matrix exceeds 1000 variants")
            entries.append((source, axes))
    return entries


async def _published_matrix_cases(
    repo: ResourceRepository, entries: list[tuple[_MatrixSource, _CaseAxes]]
) -> set[str]:
    """在当前工作区一次读取参与执行的用例版本；同一用例的多个套件条目、数据行和浏览器共用发布状态。"""
    case_ids = {axes.case_id for _, axes in entries if axes.roles and axes.browsers}
    if not case_ids:
        return set()
    statement = select(ResourceVersion.id).where(
        ResourceVersion.workspace_id == repo.scope.workspace_id,
        ResourceVersion.id.in_(case_ids),
    )
    return set(await repo.session.scalars(statement))


async def validated_run_receipt(
    repo: ResourceRepository, version: ResourceVersion
) -> tuple[Job, ValidationReceipt]:
    """确认发布版本、验证回执和受管作业的来源及修订一致，预览可完成来源复核而无需加载编译正文。"""
    receipt = await repo.receipt(version.receipt_id)
    if (
        not receipt
        or receipt.resource_id != version.resource_id
        or receipt.revision != version.draft_revision
        or receipt.engine_version != version.engine_version
    ):
        raise Problem(
            409,
            "COMPILED_PROVENANCE_REQUIRED",
            "Published executable requires managed provenance",
        )
    validation = await repo.job(receipt.job_id)
    if not validation_origin_matches(validation, receipt):
        raise Problem(
            409,
            "COMPILED_PROVENANCE_REQUIRED",
            "Published receipt no longer matches completed validation",
        )
    if receipt.source_hash != version.source_hash:
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Published source identity differs")
    return validation, receipt


async def validated_run_source(
    repo: ResourceRepository, version: ResourceVersion
) -> tuple[Job, dict[str, Any], dict[str, Any], ValidationReceipt]:
    """创建 Run 时进一步校验冻结源摘要和编译描述的契约，再核对描述所列文件的实际大小。"""
    validation, receipt = await validated_run_receipt(repo, version)
    source = json.loads((await repo.artifact(validation.snapshot_hash)).content)
    if (
        asset_source_hash(source) != source["sourceHash"]
        or source["sourceHash"] != receipt.source_hash
    ):
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Published source identity differs")
    bundle = json.loads((await repo.artifact(receipt.compiled_bundle_sha256)).content)
    if (
        validate_schema("CompiledAssetBundle", bundle)
        or bundle["sourceHash"] != source["sourceHash"]
    ):
        raise Problem(
            409,
            "COMPILED_PROVENANCE_REQUIRED",
            "Compiled descriptor differs from source",
        )
    for file in bundle["files"]:
        if (await repo.artifact(file["sha256"])).size_bytes != file["sizeBytes"]:
            raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Compiled bytes differ")
    return validation, source, bundle, receipt


async def _draft_matrix(
    repo: ResourceRepository, data: dict[str, Any]
) -> list[tuple[_MatrixSource, _CaseAxes]]:
    """调试运行只从指定验证任务的冻结源选择根资产及数据行，所选行保留该资产原有的矩阵顺序。"""
    validation = await repo.job(data["draftValidationJobId"])
    if validation.kind != "VALIDATE":
        raise Problem(422, "INVALID_DRAFT_CANDIDATE", "Immutable validation candidate required")
    source = json.loads((await repo.artifact(validation.snapshot_hash)).content)
    return frozen_draft_matrix(validation, source, data)


def frozen_draft_matrix(
    validation: Job | FrozenValidation, source: dict[str, Any], data: dict[str, Any]
) -> list[tuple[_MatrixSource, _CaseAxes]]:
    """复用冻结候选的根资产和有序数据选择，源读取由各自仓储负责。"""
    selected_rows = None
    target = source["validationTarget"]["versionId"]
    root = next(a for a in source["assets"] if a["versionId"] == target)
    if root["kind"] not in {"CASE", "SUITE"}:
        raise Problem(422, "INVALID_DRAFT_CANDIDATE", "Candidate must select CASE or SUITE")
    if (data_row_keys := data.get("dataRowKeys")) is not None:
        dataset_id = root["document"].get("datasetVersionId")
        if root["kind"] != "CASE" or not dataset_id:
            raise Problem(
                422,
                "INVALID_DATA_ROW_SELECTION",
                "Rows require a draft CASE with a dataset",
            )
        dataset_asset = next(
            (
                asset
                for asset in source["assets"]
                if asset["versionId"] == dataset_id and asset["kind"] == "DATASET"
            ),
            None,
        )
        if dataset_asset is None:
            raise Problem(422, "INVALID_DATA_ROW_SELECTION", "Draft matrix dataset is not frozen")
        selected_rows = selected_dataset_rows(dataset_asset["document"], data_row_keys)
    return _admit_matrix([(root, source, validation, None)], data, selected_rows)


@dataclass(frozen=True)
class _RunDispatch:
    """一次运行的设备列表、执行位置与环境版本在准入后固定，所有待派发的测试任务共享这些限制。"""

    runtime_ids: list[str]
    location: str
    environment_id: str
    environment_resource_id: str
    environment: dict[str, Any]


@dataclass(frozen=True)
class _RunRole:
    """同一角色下的浏览器和数据行共享已核验的身份与适配器，夹具身份只在用例明确引用夹具时加入。"""

    key: str
    identities: list[dict[str, Any]]
    adapters: list[dict[str, Any]]
    browser_sso: bool


@dataclass(frozen=True)
class ExecutionVariant:
    id: str
    workspace_id: str
    run_id: str
    case_version_id: str
    published_case_version_id: str | None
    candidate_version_id: str | None
    source_snapshot_hash: str
    variant_key: str
    provenance: dict[str, Any]
    state: str


@dataclass(frozen=True)
class _RunVariant:
    """一个矩阵变体同时标识其冻结来源、套件条目、执行角色、浏览器及具体数据行，供快照和入队共同使用。"""

    source: _MatrixSource
    axes: _CaseAxes
    role: _RunRole
    browser: str
    row: dict[str, Any] | None

    def execution(self, workspace_id: str, run_id: str, published: bool) -> ExecutionVariant:
        """从同一份来源字段生成执行身份和可回读的来源记录，候选用例与发布用例分别保存其版本归属。"""
        provenance = {
            "selectionIndex": self.source.selection_index,
            "suiteEntryIndex": self.axes.ordinal,
            "caseVersionId": self.axes.case_id,
            "datasetVersionId": self.axes.dataset_id,
            "rowKey": self.row["key"] if self.row else None,
            "roleKey": self.role.key,
            "browser": self.browser,
            "validationJobId": self.source.validation.id,
        }
        return ExecutionVariant(
            id=str(uuid4()),
            workspace_id=workspace_id,
            run_id=run_id,
            case_version_id=self.axes.case_id,
            published_case_version_id=(self.axes.case_id if published else None),
            candidate_version_id=(None if published else self.axes.case_id),
            source_snapshot_hash=self.source.validation.snapshot_hash,
            variant_key=sha256(canonical_bytes(provenance)).hexdigest(),
            provenance=provenance,
            state="QUEUED",
        )

    def snapshot(
        self,
        execution: ExecutionVariant,
        dispatch: _RunDispatch,
        variables: dict[str, Any],
    ) -> dict[str, Any]:
        """先按旧版执行上下文校验冻结字段，再根据来源投影联网快照；任一校验失败由原事务回滚执行记录。"""
        document = self.source.assets[self.axes.case_id]["document"]
        frozen = {
            "schemaVersion": "1.0",
            "workspaceId": execution.workspace_id,
            "runId": execution.run_id,
            "caseExecutionId": execution.id,
            "caseVersionId": self.axes.case_id,
            "assetSourceHash": self.source.snapshot["sourceHash"],
            "environmentVersionId": dispatch.environment_id,
            "environment": dispatch.environment,
            "roleKey": self.role.key,
            "browser": self.browser,
            "variables": variables,
            **(
                {"datasetBindings": document["datasetBindings"]}
                if document.get("datasetBindings")
                else {}
            ),
            "secretVersions": [
                {"secretRef": r["secretRef"], "versionId": r["secretVersionId"]}
                for r in self.role.identities
            ],
            "authAdapters": self.role.adapters,
            "namespace": "attempt_" + execution.id.replace("-", ""),
            "attemptNo": 1,
            "suiteEntryIndex": self.axes.ordinal,
            **(
                {
                    "dataRow": execution_data_row(self.row),
                    "datasetVersionId": self.axes.dataset_id,
                }
                if self.row
                else {}
            ),
        }
        if validate_schema("ExecutionSnapshotV1", frozen):
            raise Problem(422, "INVALID_SNAPSHOT", "Frozen execution context is invalid")
        return project_execution(frozen, self.source.snapshot)

    def resource_keys(self, environment_resource_id: str) -> list[str]:
        """先按身份允许列表生成占用键，再追加当前数据行的资源键，使同名行在不同数据集之间保持隔离。"""
        resource_keys = [
            sha256(
                canonical_bytes(
                    [
                        "identity",
                        environment_resource_id,
                        identity["secretRef"],
                        allowed,
                    ]
                )
            ).hexdigest()
            for identity in self.role.identities
            for allowed in identity["allowedIdentityIds"]
        ]
        if self.axes.dataset_id and self.row:
            resource_keys.append(
                sha256(
                    canonical_bytes(
                        [
                            "data",
                            self.source.assets[self.axes.dataset_id]["resourceId"],
                            self.row["key"],
                        ]
                    )
                ).hexdigest()
            )
        return resource_keys

    def manifest(
        self, workspace_id: str, execution_id: str, job_id: str, snapshot_hash: str
    ) -> dict[str, Any]:
        """生成测试任务清单，保留编译依赖或已经验证的编译产物。"""
        manifest = {
            "schemaVersion": "1.0",
            "workspaceId": workspace_id,
            "jobId": job_id,
            "kind": "TEST",
            "snapshotSha256": snapshot_hash,
            "engineVersion": self.source.snapshot["engineVersion"],
            "caseExecutionId": execution_id,
            "executionSnapshotSha256": snapshot_hash,
            "caseVersionId": self.axes.case_id,
        }
        if self.source.bundle_hash:
            manifest["compiledBundleSha256"] = self.source.bundle_hash
        else:
            manifest["pendingValidationJobId"] = self.source.validation.id
        return manifest

    def cleanup_snapshot(
        self, dispatch: _RunDispatch, workspace_id: str, frozen: dict[str, Any]
    ) -> dict[str, Any] | None:
        """在用例使用夹具时生成同一环境和命名空间的清理快照。"""
        document = self.source.assets[self.axes.case_id]["document"]
        fixture_id = document.get("fixtureVersionId")
        if not fixture_id:
            return None
        return {
            "schemaVersion": "1.0",
            "workspaceId": workspace_id,
            "namespace": frozen["namespace"],
            "fixtureVersionId": fixture_id,
            "fixture": self.source.assets[fixture_id]["document"],
            "environment": dispatch.environment,
            "authAdapters": self.role.adapters,
            "engineVersion": self.source.snapshot["engineVersion"],
        }

    def required_capabilities(
        self, dispatch: _RunDispatch, frozen: dict[str, Any], cleanup_hash: str | None
    ) -> dict[str, Any]:
        """冻结原有调度能力、执行主体所选择的设备和相关资源键。"""
        return {
            "engineVersion": self.source.snapshot["engineVersion"],
            **({"connectedDatasets": "2.0"} if frozen["schemaVersion"] == "2.0" else {}),
            **http_capabilities(self.source.snapshot),
            "browser": self.browser,
            "environmentVersionId": dispatch.environment_id,
            "resourceKeys": self.resource_keys(dispatch.environment_resource_id),
            "runtimeIds": dispatch.runtime_ids,
            **({"cleanupSnapshotSha256": cleanup_hash} if cleanup_hash else {}),
            **(
                {"validationJobId": self.source.validation.id}
                if not self.source.bundle_hash
                else {}
            ),
        }


def execution_identities(
    environment: dict[str, Any], role_key: str, document: dict[str, Any]
) -> list[dict[str, Any]]:
    """选择当前变体的主要身份和必要的夹具身份。"""
    role = next((item for item in environment["roles"] if item["roleKey"] == role_key), None)
    if role is None:
        raise Problem(422, "ROLE_UNAVAILABLE", "Selected role is absent from Environment")
    identities = [role]
    if document.get("fixtureVersionId"):
        if not environment.get("fixtureIdentity"):
            raise Problem(422, "FIXTURE_IDENTITY_REQUIRED", "Fixture identity is required")
        identities.append(environment["fixtureIdentity"])
    return identities


@dataclass(frozen=True)
class _RunQueue:
    """在调用方现有事务中保存用例执行、快照和测试任务，所有写入沿用同一运行的工作区和调度约束。"""

    repo: ResourceRepository
    run: Run
    dispatch: _RunDispatch
    data: dict[str, Any]
    service_token_id: str | None

    async def _freeze_role(self, role_key: str, document: dict[str, Any]) -> _RunRole:
        """读取调度环境中的角色及所需夹具身份，核验身份适配器与站点范围后供本角色下的变体复用。"""
        environment = self.dispatch.environment
        identities = execution_identities(environment, role_key, document)
        adapters = await IdentityRegistry().freeze(self.repo.session, self.repo.scope, identities)
        validate_browser_sso_scope(environment, adapters)
        return _RunRole(role_key, identities, adapters, uses_browser_sso(identities[0], adapters))

    async def _enqueue(
        self, variant: _RunVariant, published: bool, variables: dict[str, Any]
    ) -> dict[str, Any]:
        """先刷新执行外键，再依次保存执行快照、清单及可选清理快照；最后把对应的排队任务加入当前会话。"""
        execution = variant.execution(self.run.workspace_id, self.run.id, published)
        self.repo.session.add(CaseExecution(**asdict(execution)))
        await self.repo.session.flush()
        frozen = variant.snapshot(execution, self.dispatch, variables)
        snapshot_hash = await self.repo.store(canonical_bytes(frozen))
        jid = str(uuid4())
        manifest = variant.manifest(self.run.workspace_id, execution.id, jid, snapshot_hash)
        manifest_hash = await self.repo.store(canonical_bytes(manifest))
        cleanup = variant.cleanup_snapshot(self.dispatch, self.run.workspace_id, frozen)
        cleanup_hash = await self.repo.store(canonical_bytes(cleanup)) if cleanup else None
        self.repo.session.add(
            Job(
                id=jid,
                workspace_id=self.run.workspace_id,
                kind="TEST",
                subject_id=execution.id,
                run_id=self.run.id,
                case_execution_id=execution.id,
                state="QUEUED",
                snapshot_hash=snapshot_hash,
                manifest_hash=manifest_hash,
                requested_runtime_id=(
                    self.dispatch.runtime_ids[0] if len(self.dispatch.runtime_ids) == 1 else None
                ),
                requested_location=self.dispatch.location,
                max_retries=self.data.get("maxRetries", 0),
                required_capabilities=variant.required_capabilities(
                    self.dispatch, frozen, cleanup_hash
                ),
                requester_service_token_id=self.service_token_id,
                created_by=self.run.created_by,
                created_at=now(),
            )
        )
        return {
            "caseExecutionId": execution.id,
            "snapshotSha256": snapshot_hash,
            "provenance": execution.provenance,
        }

    async def enqueue_matrix(
        self, entries: list[tuple[_MatrixSource, _CaseAxes]]
    ) -> list[dict[str, Any]]:
        """按来源、套件、角色、浏览器和数据行的原有顺序持久化变体，返回同序的运行快照索引。"""
        matrix = []
        variables = self.data.get("variables", {})
        published_ids = await _published_matrix_cases(self.repo, entries)
        for source, axes in entries:
            document = source.assets[axes.case_id]["document"]
            validate_initial_variables(document.get("initialVariables", {}), variables)
            for role_key in axes.roles:
                role = await self._freeze_role(role_key, document)
                for browser in axes.browsers:
                    if role.browser_sso and browser != "chromium":
                        raise Problem(422, "SSO_SCOPE_UNAVAILABLE", "Browser SSO requires Chromium")
                    for row in axes.rows:
                        variant = _RunVariant(source, axes, role, browser, row)
                        matrix.append(
                            await self._enqueue(variant, axes.case_id in published_ids, variables)
                        )
        return matrix


class RunService:
    """在已授权的工作区创建、展开及取消运行。"""

    def __init__(self, session: AsyncSession, actor: User | ServicePrincipal):
        """保存用户或独立服务主体并将审计归因单独保存，服务账号不会借用创建者的登录状态；计划标识只由受限触发服务设置，
        后续准入使用当前主体权限而非用户外键来判断是否允许执行。
        """
        self.session, self.actor = session, actor
        self.plan_id: str | None = None
        self.attribution = (
            actor.attributed_user_id if isinstance(actor, ServicePrincipal) else actor.id
        )

    async def authorize(self, workspace_id: str) -> None:
        """员工派发需要当前空间执行权限，独立服务主体则必须具有显式计划和触发范围；缺少计划时立即拒绝通用创建路径，
        避免受限令牌通过直接构造运行选择扩大其执行资源范围。
        """
        if isinstance(self.actor, ServicePrincipal):
            if not self.plan_id:
                raise Problem(403, "PLAN_REQUIRED", "Service execution requires an explicit plan")
            await self.actor.require(self.session, workspace_id, self.plan_id, "trigger")
        else:
            await WorkspaceRepository(self.session, WorkspaceScope(workspace_id)).authorize(
                self.actor, Permission.EXECUTE, write=True
            )

    async def get(self, workspace_id: str, run_id: str) -> Run:
        """普通员工按当前空间成员资格读取运行，服务主体只读取当前授权计划的在线运行并复核冻结设备选择；
        不存在或跨空间的编号统一拒绝，原始证据权限仍由报告入口独立判定。
        """
        if isinstance(self.actor, ServicePrincipal):
            return await self.actor.run(self.session, workspace_id, run_id)
        await WorkspaceRepository(self.session, WorkspaceScope(workspace_id)).authorize(self.actor)
        run = await self.session.get(Run, run_id)
        if not run or run.workspace_id != workspace_id:
            raise Problem(404, "RUN_NOT_FOUND", "Run not found")
        return run

    async def _dispatch(self, repo: ResourceRepository, data: dict[str, Any]) -> _RunDispatch:
        """先验证选择形状，再核对每台设备的派发权限、执行位置和发布环境，沿用请求中声明的设备顺序。"""
        workspace_id = repo.scope.workspace_id
        if (
            sum(k in data for k in ["caseVersionIds", "suiteVersionId", "draftValidationJobId"])
            != 1
        ):
            raise Problem(
                400,
                "INVALID_SELECTION",
                "Select CASE versions, one SUITE or one immutable draft validation job",
            )
        data_row_keys = data.get("dataRowKeys")
        if data_row_keys is not None and "draftValidationJobId" not in data:
            raise Problem(422, "INVALID_DATA_ROW_SELECTION", "Rows require a frozen draft CASE")
        runtimes = [
            (
                await self.actor.runtime(self.session, workspace_id, self.plan_id or "", rid)
                if isinstance(self.actor, ServicePrincipal)
                else await RuntimeService(self.session).require_dispatch(
                    self.actor, workspace_id, rid
                )
            )
            for rid in data["runtimeIds"]
        ]
        if not runtimes:
            raise Problem(422, "RUNTIME_REQUIRED", "Explicit Runtime selection required")
        locations = {r.location for r in runtimes}
        location = data.get("executionLocation") or (
            next(iter(locations)) if len(locations) == 1 else None
        )
        if not location or any(r.location != location for r in runtimes):
            raise Problem(
                422,
                "RUNTIME_LOCATION_MISMATCH",
                "Selected Runtimes must match requested execution location",
            )
        environment_version = await repo.version(data["environmentVersionId"])
        if environment_version.kind != "ENVIRONMENT":
            raise Problem(422, "ENVIRONMENT_REQUIRED", "Selected published Environment is required")
        return _RunDispatch(
            [runtime.id for runtime in runtimes],
            location,
            environment_version.id,
            environment_version.resource_id,
            environment_version.document_json["document"],
        )

    async def _selected_matrix(
        self, repo: ResourceRepository, data: dict[str, Any]
    ) -> list[tuple[_MatrixSource, _CaseAxes]]:
        """从发布版本及其受管验证回执建立矩阵，保留重验证任务的派发主体，并在入库之前核算整批上限。"""
        if "draftValidationJobId" in data:
            return await _draft_matrix(repo, data)
        selections = []
        ids = [data["suiteVersionId"]] if "suiteVersionId" in data else data["caseVersionIds"]
        for version_id in ids:
            version = await repo.version(version_id)
            if version.kind != ("SUITE" if "suiteVersionId" in data else "CASE"):
                raise Problem(422, "INVALID_SELECTION", "Resource kind differs from selection")
            validation, source, bundle, receipt = await validated_run_source(repo, version)
            root = next(a for a in source["assets"] if a["versionId"] == version.id)
            validation, bundle_hash = await revalidate_bundle(
                repo,
                validation,
                source,
                bundle,
                receipt,
                requester=self.attribution,
                service_token=(
                    self.actor.token_id if isinstance(self.actor, ServicePrincipal) else None
                ),
                plan_id=self.plan_id,
            )
            selections.append((root, source, validation, bundle_hash))
        return _admit_matrix(selections, data, None)

    async def create(self, workspace_id: str, key: str, data: dict[str, Any]) -> dict[str, Any]:
        """复用已验证发布来源冻结运行并展开用例矩阵，在创建任何变体前计算既有千条上限；主体权限、
        设备选择和幂等摘要先行验证，服务账号仅保留创建者归因而不继承员工访问权。
        """
        await self.authorize(workspace_id)
        if not key or len(key) > 160:
            raise Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "Bounded idempotency key required")
        request_hash = sha256(
            canonical_bytes(
                {
                    "actorId": (
                        self.actor.token_id
                        if isinstance(self.actor, ServicePrincipal)
                        else self.actor.id
                    ),
                    "request": data,
                }
            )
        ).hexdigest()
        existing = (
            await self.session.execute(
                select(Run).where(Run.workspace_id == workspace_id, Run.idempotency_key == key)
            )
        ).scalar_one_or_none()
        if existing:
            if existing.request_hash != request_hash:
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Run request changed")
            return run_dto(existing)
        if (
            await self.session.execute(
                select(func.count()).select_from(Run).where(Run.state != "FINISHED")
            )
        ).scalar_one() >= 10:
            raise Problem(429, "RUN_LIMIT", "At most ten unfinished Runs are admitted")
        repo = ResourceRepository(self.session, WorkspaceScope(workspace_id))
        dispatch = await self._dispatch(repo, data)
        entries = await self._selected_matrix(repo, data)
        run = Run(
            id=str(uuid4()),
            workspace_id=workspace_id,
            created_by=self.attribution,
            idempotency_key=key,
            request_hash=request_hash,
            trigger_kind="DEBUG" if "draftValidationJobId" in data else "MANUAL",
            source=dispatch.location,
            state="QUEUED",
            snapshot_hash=await repo.store(canonical_bytes({"request": data})),
            created_at=now(),
        )
        self.session.add(run)
        await self.session.flush()
        queue = _RunQueue(
            repo,
            run,
            dispatch,
            data,
            self.actor.token_id if isinstance(self.actor, ServicePrincipal) else None,
        )
        matrix = await queue.enqueue_matrix(entries)
        run.snapshot_hash = await repo.store(
            canonical_bytes({"runId": run.id, "request": data, "matrix": matrix})
        )
        if not matrix:
            run.state, run.outcome, run.reason_code = "FINISHED", "INCOMPLETE", "NO_CASES_SELECTED"
        return run_dto(run)

    async def cancel(self, workspace_id: str, run_id: str) -> dict[str, Any]:
        """员工取消继续要求空间执行权，独立服务主体则要求当前计划的取消范围并重新核对设备授权；已完成运行返回原有终态，
        其他运行只请求取消并由现有进程回收路径证明真实停止。
        """
        if isinstance(self.actor, ServicePrincipal):
            run = await self.actor.run(self.session, workspace_id, run_id, "cancel")
        else:
            await self.authorize(workspace_id)
            run = await self.get(workspace_id, run_id)
        if run.state == "FINISHED":
            return run_dto(run)
        run.state, run.reason_code = "CANCEL_REQUESTED", "USER_CANCELLED"
        jobs = (
            (
                await self.session.execute(
                    select(Job).where(
                        Job.has_run_id.is_(True),
                        Job.run_id_value == run.id,
                        Job.state != "FINISHED",
                    )
                )
            )
            .scalars()
            .all()
        )
        active = False
        for job in jobs:
            assigned = (
                await self.session.get(Attempt, job.active_attempt_id)
                if job.active_attempt_id
                else None
            )
            if assigned and assigned.phase != "FINISHED":
                job.state = "CANCEL_REQUESTED"
                active = True
            else:
                await cancel_queued_job(self.session, job)
        if not active:
            cases = (
                (
                    await self.session.execute(
                        select(CaseExecution).where(CaseExecution.run_id == run.id)
                    )
                )
                .scalars()
                .all()
            )
            previous = run.state
            run.state, run.outcome = (
                "FINISHED",
                aggregate([c.outcome or "INCOMPLETE" for c in cases]),
            )
            await record_run_transition(self.session, run, previous)
        return run_dto(run)
