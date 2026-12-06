"""RunService creates idempotent Runs in a Workspace, expands case executions into TEST Jobs, and handles cancellation.

The default budget is thirty minutes. create binds published or frozen draft case versions; an
idempotency_key conflict reuses the existing Run. cancel finalizes an unstarted retry immediately
while preserving existing failure semantics.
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
    """Lists, details, and reports reuse run state and date serialization."""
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
    """Filter roles and browsers by a suite entry's override or the case default.

    Admission counting, actual expansion, and conversation preview use the same match semantics.
    """
    roles = [r for r in variant.get("roleKeys", [default_role]) if r in selection["roleKeys"]]
    browsers = [
        b for b in variant.get("browsers", selection["browsers"]) if b in selection["browsers"]
    ]
    return roles, browsers


@dataclass(frozen=True)
class FrozenValidation:
    """The matrix needs only the validation job ID and its frozen source address."""

    id: str
    snapshot_hash: str


@dataclass(frozen=True)
class _MatrixSource:
    """Suite entries from the same frozen source share the asset index, validation job, and compilation artifact.

    Source sequence numbers preserve original request order.
    """

    selection_index: int
    snapshot: dict[str, Any]
    assets: dict[str, dict[str, Any]]
    validation: JobRow | FrozenValidation
    bundle_hash: str | None


@dataclass(frozen=True)
class _CaseAxes:
    """Preserve the suite's original position and the order of rows, roles, and browsers.

    A case without a matrix dataset participates in expansion with a single empty row.
    """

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
    """A suite entry's dataset takes priority over case defaults.

    Rows selected by a debug request are already ordered by the original frozen dataset order.
    """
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
    selections: Sequence[
        tuple[dict[str, Any], dict[str, Any], JobRow | FrozenValidation, str | None]
    ],
    data: dict[str, Any],
    selected_rows: list[dict[str, Any]] | None,
) -> list[tuple[_MatrixSource, _CaseAxes]]:
    """First account for the full run's thousand-entry limit, then create executions from the same frozen dimensions.

    Admission and actual expansion must not diverge.
    """
    entries = []
    cardinality = 0
    for index, (root, snapshot, validation, bundle_hash) in enumerate(selections):
        assets = {asset["versionId"]: asset for asset in snapshot["assets"]}
        source = _MatrixSource(index, snapshot, assets, validation, bundle_hash)
        for axes in _case_axes(root, assets, data, selected_rows):
            # Accumulate the Cartesian product size by role, browser, and row count; when over the
            # limit, no Run or execution snapshot has been saved yet.
            cardinality += len(axes.rows) * len(axes.roles) * len(axes.browsers)
            if cardinality > 1000:
                raise Problem(413, "MATRIX_LIMIT", "Run matrix exceeds 1000 variants")
            entries.append((source, axes))
    return entries


def frozen_draft_matrix(
    validation: JobRow | FrozenValidation, source: dict[str, Any], data: dict[str, Any]
) -> list[tuple[_MatrixSource, _CaseAxes]]:
    """Reuse the frozen candidate's root asset and ordered data selection.

    Source reads are handled by each repository.
    """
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
    """A run's device list, execution location, and environment version are fixed after admission.

    All pending test jobs share these constraints.
    """

    runtime_ids: list[str]
    location: str
    environment_id: str
    environment_resource_id: str
    environment: dict[str, Any]


@dataclass(frozen=True)
class _RunRole:
    """Browsers and data rows under the same role share the verified identity and adapter.

    Fixture identities join only when the case explicitly references a fixture.
    """

    key: str
    identities: list[dict[str, Any]]
    adapters: list[dict[str, Any]]
    browser_sso: bool


@dataclass(frozen=True)
# Frozen execution variants mirror the fields consumed by run persistence.
class ExecutionVariant:  # pylint: disable=too-many-instance-attributes
    """Hold one concrete execution variant and its frozen source references."""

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
    """A matrix variant identifies its frozen source, suite entry, execution role, browser, and concrete data row.

    Snapshots and enqueue share it.
    """

    source: _MatrixSource
    axes: _CaseAxes
    role: _RunRole
    browser: str
    row: dict[str, Any] | None

    def matrix_coordinates(self) -> dict[str, Any]:
        """Return the frozen variant identifiers shared by preview and execution provenance."""
        return {
            "suiteEntryIndex": self.axes.ordinal,
            "caseVersionId": self.axes.case_id,
            "datasetVersionId": self.axes.dataset_id,
            "rowKey": self.row["key"] if self.row else None,
            "roleKey": self.role.key,
            "browser": self.browser,
        }

    def execution(self, workspace_id: str, run_id: str, published: bool) -> ExecutionVariant:
        """Generate the execution identity and a readable source record from the same source fields.

        Candidate and published cases separately store their version ownership.
        """
        provenance = {
            "selectionIndex": self.source.selection_index,
            **self.matrix_coordinates(),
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
        """First validate frozen fields against the legacy execution context.

        Then project the connected snapshot from the source; any validation failure rolls back the
        execution record in the original transaction.
        """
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
        """Generate the occupancy key from the identity allowlist, then append the current data row's resource key.

        Same-named rows stay isolated across different datasets.
        """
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
        """Generate the test job manifest from compiled dependencies and artifacts.

        Compilation dependencies or already verified compilation artifacts are retained.
        """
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
        """Generate a cleanup snapshot for the same environment and namespace when the case uses fixtures."""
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
        """Freeze the original scheduling capability and selected related resource keys.

        The devices selected by the executing principal are included.
        """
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
    """Select the current variant's primary identity and necessary fixture identities."""
    role = next((item for item in environment["roles"] if item["roleKey"] == role_key), None)
    if role is None:
        raise Problem(422, "ROLE_UNAVAILABLE", "Selected role is absent from Environment")
    identities = [role]
    if document.get("fixtureVersionId"):
        if not environment.get("fixtureIdentity"):
            raise Problem(422, "FIXTURE_IDENTITY_REQUIRED", "Fixture identity is required")
        identities.append(environment["fixtureIdentity"])
    return identities
