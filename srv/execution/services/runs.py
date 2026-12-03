"""RunService 在 Workspace 内创建幂等 Run、展开用例执行为 TEST Job，并处理取消；预算默认三十分钟。create
绑定已发布或冻结草稿用例版本；idempotency_key 冲突复用既有 Run。

cancel 对未启动重试立即收尾并保留既有失败语义。
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from hashlib import sha256
from typing import Any, TYPE_CHECKING
from uuid import uuid4
from srv.core.contracts import _schema, canonical_bytes, validate_schema
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.resources.datasets.services.connected_datasets import (
    http_capabilities,
    project_execution,
)
from srv.resources.services.snapshots import (
    dataset_matrix_rows,
    execution_data_row,
    selected_dataset_rows,
)

if TYPE_CHECKING:
    from srv.execution.models import JobRow, RunRow




def run_representation(run_id: str, run: RunRow) -> dict[str, Any]:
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
    validation: JobRow | FrozenValidation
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
    selections: Sequence[tuple[dict[str, Any], dict[str, Any], JobRow | FrozenValidation, str | None]],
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










def frozen_draft_matrix(
    validation: JobRow | FrozenValidation, source: dict[str, Any], data: dict[str, Any]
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
