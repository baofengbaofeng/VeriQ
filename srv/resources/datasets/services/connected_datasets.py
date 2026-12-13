"""The complete frozen source is stored only server-side within the workspace.

Connected tasks use an independent projection with static rows removed, while compilation receipts
still use the original version digest.
"""

import json
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from hashlib import sha256
from typing import TYPE_CHECKING, Any


from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.credentials.registry import uses_browser_sso
from srv.core.problem import Problem
from srv.resources.services.snapshots import case_step_lists, execution_data_row

if TYPE_CHECKING:
    from srv.execution.models import JobRow


def _browser_sso_subject(subject: dict[str, Any]) -> bool:
    """Determine browser authentication requirements from frozen role keys and adapter version pairs.

    Authentication configuration of other roles must not change this evidence channel.
    """
    role = next(
        (
            r
            for r in subject.get("environment", {}).get("roles", [])
            if r["roleKey"] == subject.get("roleKey")
        ),
        None,
    )
    return role is not None and uses_browser_sso(role, subject.get("authAdapters", []))


def protected_subject(subject: dict[str, Any]) -> bool:
    """Identify dataset versions, named queries, and browser SSO from the frozen case.

    The presence of any requires structured redacted evidence.
    """
    return bool(
        subject.get("datasetVersionId")
        or subject.get("datasetBindings")
        or _browser_sso_subject(subject)
    )


def project_protected_event_context(
    subject: dict[str, Any],
    manifest: dict[str, Any],
    *,
    source: dict[str, Any] | None = None,
    workspace_id: str | None = None,
    case_version_id: str | None = None,
) -> dict[str, Any]:
    """Generate step and assertion scopes for protected events from the bound frozen case and source.

    When no source passed validation, keep an empty allowed scope.
    """
    ctx: dict[str, Any] = {
        "subject": subject,
        "manifest": manifest,
        "steps": {},
        "sources": {},
        "httpAssertions": {},
        "browserSso": _browser_sso_subject(subject),
    }
    if source is None or case_version_id is None:
        return ctx
    # Generate occurrence positions only from the server-retained CASE and the assets it explicitly
    # references; uploaded display metadata cannot supply any writable identifier.
    try:
        if (
            source["workspaceId"] == workspace_id
            and asset_source_hash(source) == subject["assetSourceHash"]
            and case_version_id == manifest.get("caseVersionId")
            and case_version_id in source["entryCaseVersionIds"]
        ):
            owners = [
                a
                for a in source["assets"]
                if a["versionId"] == case_version_id and a["kind"] == "CASE"
            ]
            if len(owners) != 1 or owners[0]["document"].get("datasetBindings", {}) != subject.get(
                "datasetBindings", {}
            ):
                return ctx
            ctx["steps"], ctx["sources"] = protected_occurrences(
                source, case_version_id, subject, http_assertions=ctx["httpAssertions"]
            )
    except (TypeError, KeyError, ValueError, IndexError, AttributeError, RecursionError):
        # An invalid or incomplete frozen association leaves only a closed protocol state; any step,
        # assertion, or observer fact is rejected before persistence.
        pass
    return ctx


def _wire(path: str) -> str:
    return "v_" + sha256(path.encode("utf-8")).hexdigest()


def _uses_matrix(value: object, fields: set[str]) -> bool:
    if isinstance(value, dict):
        return any(_uses_matrix(v, fields) for v in value.values())
    if isinstance(value, list):
        return any(_uses_matrix(v, fields) for v in value)
    pattern = r"\{\{data\.([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z_][A-Za-z0-9_]*)*\}\}"
    return isinstance(value, str) and any(key in fields for key in re.findall(pattern, value))


def _scoped(fields: set[str], parameters: dict[str, Any]) -> set[str]:
    return (fields - parameters.keys()) | {
        key for key, value in parameters.items() if _uses_matrix(value, fields)
    }


def protected_occurrences(
    source: dict[str, Any],
    case_id: str,
    subject: dict[str, Any],
    *,
    http_assertions: dict[tuple[str, str], str] | None = None,
) -> tuple[dict[str, set[str]], dict[tuple[str, str], tuple[str, str]]]:
    """Traverse one real CASE with the same expansion paths and budgets as the compiler.

    Validate reference kinds layer by layer and inherit the template's WARN.
    """
    versions = {asset["versionId"]: (index, asset) for index, asset in enumerate(source["assets"])}
    if len(versions) != len(source["assets"]):
        raise ValueError("DUPLICATE_VERSION")
    steps: dict[str, set[str]] = {}
    assertions: dict[tuple[str, str], tuple[str, str]] = {}
    count = 0

    def document(vid: str, kind: str) -> dict[str, Any]:
        asset = versions[vid][1]
        if asset["kind"] != kind or not isinstance(asset["document"], dict):
            raise ValueError("REFERENCE_KIND_MISMATCH")
        return asset["document"]

    def collect_assertions(
        items: list[dict[str, Any]],
        parent: str,
        step_id: str,
        fields: set[str],
        nesting: tuple[int, bool] = (0, False),
    ) -> None:
        nonlocal count
        depth, warn = nesting
        for index, item in enumerate(items):
            count += 1
            if depth > 5 or count > 5000:
                raise ValueError("EXPANDED_ASSERTION_LIMIT")
            path = f"{parent}/{index}"
            severity = "WARN" if warn else item["severity"]
            if item["type"] == "template":
                child = document(item["versionId"], "ASSERTION_TEMPLATE")
                collect_assertions(
                    child["assertions"],
                    path + "/template",
                    step_id,
                    _scoped(fields, item.get("parameters", {})),
                    (depth + 1, severity == "WARN"),
                )
                continue
            label = "CASE"
            if "datasetExpected" in item:
                vid = subject["datasetBindings"][item["datasetExpected"]["alias"]]
                label = "DATASET:" + vid
                if (
                    http_assertions is not None
                    and document(vid, "DATASET").get("source", {}).get("kind") == "HTTP"
                ):
                    http_assertions[step_id, _wire(path)] = vid
            elif item["type"] != "responseSchema" and _uses_matrix(item.get("expected"), fields):
                label = "DATASET:" + subject["datasetVersionId"]
            assertions[step_id, _wire(path)] = (label, severity)

    def collect_steps(
        items: list[dict[str, Any]], parent: str, fields: set[str], depth: int = 0
    ) -> None:
        for index, step in enumerate(items):
            if depth > 5 or len(steps) >= 500:
                raise ValueError("EXPANDED_STEP_LIMIT")
            path = f"{parent}/{index}"
            step_id = _wire(path)
            steps[step_id] = {o["id"] for o in step.get("observers", [])}
            for stage in ["beforeAssertions", "afterAssertions"]:
                collect_assertions(step.get(stage, []), path + "/" + stage, step_id, fields)
            if step["action"] == "callFlow":
                collect_steps(
                    document(step["versionId"], "FLOW")["steps"],
                    path + "/flow",
                    _scoped(fields, step.get("parameters", {})),
                    depth + 1,
                )

    matrix = (
        document(subject["datasetVersionId"], "DATASET") if subject.get("datasetVersionId") else {}
    )
    fields = set(matrix.get("fields", matrix.get("columns", {})))
    for path, items in case_step_lists(document(case_id, "CASE")):
        collect_steps(items, f"/assets/{versions[case_id][0]}/document/{path}", fields)
    return steps, assertions


def _protected_assertion(
    ctx: dict[str, Any], payload: dict[str, Any], step_id: str | None, assertion_id: str | None
) -> bool:
    remote = ctx["httpAssertions"].get((step_id, assertion_id))
    sample = payload.get("sample")
    if sample is not None and (
        not remote or sample["sourceVersionId"] != remote or payload["status"] == "SKIPPED"
    ):
        return False
    if remote and sample is None and payload["status"] not in {"ERROR", "SKIPPED"}:
        return False
    return (
        (step_id, assertion_id) in ctx["sources"]
        and payload["expectedSource"] == "PROTECTED_CASE"
        and ctx["sources"][step_id, assertion_id][1] == payload["severity"]
        and payload["actual"] == {"present": False}
        and payload["expected"] is None
    )


def protected_event(ctx: dict[str, Any], event: dict[str, Any]) -> bool:
    """Protected events accept only fixed fields and compiled occurrence positions.

    Error codes stay closed through the same pre-write reduction as the SDK.
    """
    payload: dict[str, Any] = event["payload"]
    kind = event["type"]
    step_id, assertion_id = event.get("stepId"), event.get("assertionId")
    wrong_occurrence = (
        ("stepId" in event)
        != (kind in {"STEP_STARTED", "STEP_FINISHED", "ASSERTION_RESULT", "OBSERVER_RESULT"})
        or ("assertionId" in event) != (kind == "ASSERTION_RESULT")
        or ("stepId" in event and step_id not in ctx["steps"])
    )
    if (
        wrong_occurrence
        or "message" in payload
        or (
            "errorCode" in payload
            and validate_schema("ProtectedExecutionErrorCode", payload["errorCode"])
        )
    ):
        return False
    blocked_step = payload.get("blockedByStepId", step_id)
    if ("blockedByStepId" in payload and blocked_step not in ctx["steps"]) or (
        "blockedByAssertionId" in payload
        and (blocked_step, payload["blockedByAssertionId"]) not in ctx["sources"]
    ):
        return False
    if kind == "ASSERTION_RESULT":
        return _protected_assertion(ctx, payload, step_id, assertion_id)
    if kind == "OBSERVER_RESULT":
        return not payload["requests"] and payload["observerId"] in ctx["steps"][step_id]
    if kind == "ATTEMPT_STARTED":
        # The caller already validated ExecutionEventV1. The startup version is a bounded version
        # number and does not participate in frozen-engine or material-identity verification.
        return {key: value for key, value in payload.items() if key != "browserVersion"} == {
            "engineVersion": ctx["manifest"].get("engineVersion"),
            "sourceHash": ctx["subject"].get("assetSourceHash"),
        }
    return kind in {
        "STEP_STARTED",
        "STEP_FINISHED",
        "PHASE_CHANGED",
        "CLEANUP_RESULT",
        "ATTEMPT_FINISHED",
    }


def checksum(value: Any) -> str:
    """Compute a digest over agreed objects using cross-language canonical encoding.

    Before this, tree rows have already dropped execution-irrelevant ordering fields per matrix
    semantics.
    """
    return sha256(canonical_bytes(value)).hexdigest()


def http_capabilities(source: dict[str, Any]) -> dict[str, Any]:
    """Compilation must rebuild the entire immutable closure.

    A suite containing HTTP definitions therefore requires the new engine's two-component capability
    in validation and in every execution variant.
    """
    if not isinstance(source.get("assets"), list) or not all(
        isinstance(a, dict) and (a.get("kind") != "DATASET" or isinstance(a.get("document"), dict))
        for a in source["assets"]
    ):
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid frozen dataset assets")
    return (
        {"httpDatasets": "1.0"}
        if any(
            asset.get("kind") == "DATASET"
            and isinstance(asset["document"].get("source"), dict)
            and asset["document"]["source"].get("kind") == "HTTP"
            for asset in source["assets"]
        )
        else {}
    )


def project_source(source: dict[str, Any]) -> dict[str, Any]:
    """Data assets keep version, declaration, and dual digests.

    Order follows the frozen snapshot for restoration; old tasks without datasets can still read
    under the original contract.
    """
    if not any(a["kind"] == "DATASET" for a in source["assets"]):
        return source
    assets = []
    for a in source["assets"]:
        if a["kind"] != "DATASET":
            assets.append(a)
            continue
        doc = a["document"]
        schema = {k: doc[k] for k in ("schemaVersion", "columns", "shape", "fields") if k in doc}
        assets.append(
            {
                **{k: a[k] for k in ("kind", "resourceId", "versionId", "sha256")},
                "schema": schema,
                "contentSha256": checksum(doc),
            }
        )
    return {**source, "assets": assets, "schemaVersion": "2.0", "originalSha256": checksum(source)}


def project_execution(execution: dict[str, Any], source: dict[str, Any]) -> dict[str, Any]:
    """The matrix keeps only row keys and row digests for the execution catalog.

    Aliases lock their versions independently; connected format is also enabled when the source
    contains data from other suite variants.
    """
    if not any(a["kind"] == "DATASET" for a in source["assets"]):
        return execution
    projected = {**execution, "schemaVersion": "2.0"}
    if row := projected.pop("dataRow", None):
        if not projected.get("datasetVersionId"):
            raise Problem(
                409, "COMPILED_PROVENANCE_REQUIRED", "Original row has no assigned version"
            )
        projected["selectedRow"] = {
            "versionId": execution["datasetVersionId"],
            "rowKey": row["key"],
            "rowSha256": checksum(row),
        }
    return projected


def revalidation_group(
    original_id: str, requester: str, token: str | None, plan: str | None, features: dict[str, Any]
) -> str:
    """The validation job's group key binds the original publish validation, actual trigger, and plan.

    A capability upgrade generates an independent key, while a retry generation belongs to the
    original group.
    """
    return checksum(
        {
            "connectedDatasets": "2.0",
            **features,
            "validationJobId": original_id,
            "requester": requester,
            "serviceToken": token,
            "planId": plan,
        }
    )


def revalidation_key(group: str, generation: int) -> str:
    """The first generation uses the group key directly; each later failed retry has its own persistent key.

    Creation and historical traceability checks must use the same rule.
    """
    return checksum({"group": group, "generation": generation}) if generation else group


def required_revalidation(
    source: dict[str, Any], bundle: dict[str, Any], capabilities: dict[str, Any]
) -> dict[str, Any] | None:
    """Compare original and projected source digests and approved protocol capability.

    When sources agree but an old artifact still needs connected revalidation, return the required
    capability.
    """
    retained = {k: v for k, v in source.items() if k != "validationTarget"}
    expected = project_source(retained)
    if expected is retained:
        return None
    member = next((f for f in bundle["files"] if f["path"] == "source/asset-snapshot.json"), None)
    if not member:
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Compiled source missing")
    needed = http_capabilities(source)
    projected = member["sha256"] == checksum(expected) and capabilities.get("connectedDatasets")
    if projected and all(capabilities.get(k) == v for k, v in needed.items()):
        return None
    if not projected and member["sha256"] != checksum(retained):
        raise Problem(
            409, "COMPILED_PROVENANCE_REQUIRED", "Retained source differs from frozen version"
        )
    return needed


def _frozen_execution_root(source: dict[str, Any], owner: dict[str, Any]) -> dict[str, Any] | None:
    """Determine the compilation root from the original source's validation target.

    When an old source omits the target, accept only the unique suite root or the current case as an
    independent compilation root.
    """
    assets: list[dict[str, Any]] = source["assets"]
    if "validationTarget" in source:
        target = source["validationTarget"]
        if not isinstance(target, dict):
            return None
        return next(
            (
                asset
                for asset in assets
                if asset["versionId"] == target.get("versionId")
                and asset["resourceId"] == target.get("resourceId")
            ),
            None,
        )
    suites = [asset for asset in assets if asset["kind"] == "SUITE"]
    if len(suites) > 1:
        return None
    return suites[0] if suites else owner


def _matrix_variant_matches(
    source: dict[str, Any], subject: dict[str, Any], case_version_id: str
) -> bool:
    """Use the database case version as an anchor to fetch the frozen entry from the original array.

    First check the case and execution axis, then the entry coverage or the case's default matrix
    version.
    """
    index = subject["suiteEntryIndex"]
    if not isinstance(index, int) or isinstance(index, bool) or index < 0:
        return False
    if (
        subject.get("caseVersionId") != case_version_id
        or case_version_id not in source["entryCaseVersionIds"]
    ):
        return False
    owner = next(
        (
            asset
            for asset in source["assets"]
            if asset["kind"] == "CASE" and asset["versionId"] == case_version_id
        ),
        None,
    )
    root = _frozen_execution_root(source, owner) if owner else None
    if not owner or not root:
        return False
    role, browser = subject.get("roleKey"), subject.get("browser")
    document = owner["document"]
    if root["kind"] == "CASE":
        # An independent case reuses the default matrix and roles; non-zero sequence numbers in
        # historical multi-case execution records need not map to a single root's local position.
        return bool(
            root["versionId"] == case_version_id
            and role == document["roleKey"]
            and subject.get("datasetVersionId") == document.get("datasetVersionId")
        )
    if root["kind"] != "SUITE" or index >= len(root["document"]["cases"]):
        return False
    entry = root["document"]["cases"][index]
    return (
        entry["versionId"] == case_version_id
        and role in entry.get("roleKeys", [document["roleKey"]])
        and isinstance(browser, str)
        and browser in entry.get("browsers", [browser])
        and subject.get("datasetVersionId")
        == entry.get("datasetVersionId", document.get("datasetVersionId"))
    )


@dataclass(frozen=True)
class FrozenDatasetCase:
    """Carry the case identity needed by the frozen data channel.

    It links workspace, run, case version, and the server-retained original snapshot.
    """

    id: str
    workspace_id: str
    run_id: str
    case_version_id: str
    source_snapshot_hash: str


@dataclass(frozen=True)
class DatasetSelection:
    """The assigned workspace, run, environment and requested live dataset version."""

    workspace_id: str
    run_id: str | None
    environment_id: str | None
    version_id: str


async def assigned_http_dataset(
    selection: DatasetSelection,
    case: FrozenDatasetCase | None,
    subject: dict[str, Any],
    load_source: Callable[[str], Awaitable[dict[str, Any]]],
) -> dict[str, Any]:
    """Recover the HTTP dataset definition from the current frozen case's named binding.

    Check workspace, run, original closure digest, and environment version.
    """
    denied = Problem(403, "DATASET_NOT_ASSIGNED", "Dataset is not assigned to this Attempt")
    if not case or (case.workspace_id, case.run_id, case.id, case.case_version_id) != (
        selection.workspace_id,
        selection.run_id,
        subject.get("caseExecutionId"),
        subject.get("caseVersionId"),
    ):
        raise denied
    if (
        subject.get("schemaVersion") != "2.0"
        or subject.get("runId") != selection.run_id
        or subject.get("workspaceId") != selection.workspace_id
        or selection.version_id not in subject.get("datasetBindings", {}).values()
    ):
        raise denied
    source = await load_source(case.source_snapshot_hash)
    versions = {asset["versionId"]: asset for asset in source["assets"]}
    owner = versions.get(case.case_version_id, {})
    asset = versions.get(selection.version_id, {})
    document = asset.get("document")
    if (
        asset_source_hash(source) != subject.get("assetSourceHash")
        or source.get("workspaceId") != selection.workspace_id
        or owner.get("kind") != "CASE"
        or case.case_version_id not in source.get("entryCaseVersionIds", [])
        or owner["document"].get("datasetBindings") != subject["datasetBindings"]
    ):
        raise denied
    if (
        asset.get("kind") != "DATASET"
        or not isinstance(document, dict)
        or document.get("source", {}).get("kind") != "HTTP"
        or checksum({"kind": "DATASET", "document": document}) != asset["sha256"]
        or subject.get("environmentVersionId") != selection.environment_id
    ):
        raise denied
    return document


@dataclass(frozen=True)
class FrozenDatasetJob:
    """The execution scope and snapshot approved by the Attempt gate."""

    workspace_id: str
    kind: str
    capabilities: dict[str, Any]
    snapshot_hash: str


async def static_dataset_content(
    job: FrozenDatasetJob,
    selection: dict[str, Any],
    *,
    load_artifact: Callable[[str], Awaitable[bytes]],
    load_case: Callable[[], Awaitable[FrozenDatasetCase | None]],
) -> bytes:
    """Check the frozen workspace and source digest.

    Return canonical bytes verified by an independent digest, chosen by validation source, data
    version, or matrix row.
    """
    denied = Problem(403, "DATASET_NOT_ASSIGNED", "Dataset selection is not assigned to Attempt")
    subject = json.loads(await load_artifact(job.snapshot_hash))
    if subject.get("workspaceId") != job.workspace_id:
        raise denied
    mode = selection["selection"]
    if (
        job.kind == "VALIDATE"
        and mode == "VALIDATION_SOURCE"
        and job.capabilities.get("connectedDatasets")
    ):
        if asset_source_hash(subject) != subject["sourceHash"]:
            raise Problem(409, "SOURCE_HASH_MISMATCH", "Frozen validation source differs")
        return canonical_bytes(subject)
    if job.kind != "TEST" or mode == "VALIDATION_SOURCE" or subject.get("schemaVersion") != "2.0":
        raise denied
    case = await load_case()
    if not case or case.workspace_id != job.workspace_id or case.id != subject["caseExecutionId"]:
        raise denied
    source = json.loads(await load_artifact(case.source_snapshot_hash))
    _verify_execution_source(source, subject, case)
    return canonical_bytes(_selected_document(source, subject, selection, case, job.capabilities))


def _verify_execution_source(
    source: dict[str, Any], subject: dict[str, Any], case: FrozenDatasetCase
) -> None:
    if (
        source["workspaceId"] != case.workspace_id
        or asset_source_hash(source) != subject["assetSourceHash"]
    ):
        raise Problem(403, "DATASET_NOT_ASSIGNED", "Frozen source differs")


def frozen_execution_row(
    source: dict[str, Any], subject: dict[str, Any], case: FrozenDatasetCase
) -> dict[str, Any]:
    """Resolve a connected execution's exact static row using the same checks as the runtime."""
    if (
        subject.get("schemaVersion") != "2.0"
        or subject.get("workspaceId") != case.workspace_id
        or subject.get("runId") != case.run_id
        or subject.get("caseExecutionId") != case.id
        or subject.get("caseVersionId") != case.case_version_id
    ):
        raise Problem(409, "DATASET_NOT_ASSIGNED", "Frozen execution scope differs")
    _verify_execution_source(source, subject, case)
    row = subject["selectedRow"]
    selection = {"selection": "ROW", "versionId": row["versionId"], "rowKey": row["rowKey"]}
    return _selected_document(source, subject, selection, case, {})


def _selected_document(
    source: dict[str, Any],
    subject: dict[str, Any],
    selection: dict[str, Any],
    case: FrozenDatasetCase,
    capabilities: dict[str, Any],
) -> dict[str, Any]:
    mode = selection["selection"]
    denied = Problem(403, "DATASET_NOT_ASSIGNED", "Dataset selection is not assigned to Attempt")
    asset = next(
        (
            a
            for a in source["assets"]
            if a["kind"] == "DATASET" and a["versionId"] == selection["versionId"]
        ),
        None,
    )
    if not asset:
        raise denied
    doc: dict[str, Any] = asset["document"]
    if asset["sha256"] != checksum({"kind": "DATASET", "document": doc}):
        raise Problem(409, "DATASET_HASH_MISMATCH", "Frozen dataset differs")
    if doc.get("source", {}).get("kind") == "HTTP" and (
        mode != "DATASET" or capabilities.get("httpDatasets") != "1.0"
    ):
        raise denied
    if mode == "DATASET":
        return doc
    row = subject.get("selectedRow", {})
    if (
        row.get("versionId") != asset["versionId"]
        or row.get("versionId") != subject.get("datasetVersionId")
        or row.get("rowKey") != selection["rowKey"]
        or (
            "suiteEntryIndex" in subject
            and not _matrix_variant_matches(source, subject, case.case_version_id)
        )
    ):
        raise denied
    rows = doc["rows"] if doc["schemaVersion"] == "1.0" else doc["source"]["rows"]
    selected = next((execution_data_row(r) for r in rows if r["key"] == row["rowKey"]), None)
    if not selected or checksum(selected) != row["rowSha256"]:
        raise Problem(409, "ROW_HASH_MISMATCH", "Frozen row differs")
    return selected


def historical_dataset_source(source: dict[str, Any]) -> dict[str, Any] | None:
    """Identify complete datasets in historical snapshots.

    When datasets are found, validate source structure and digest, and let connected revalidation
    decide whether to download.
    """
    assets = source.get("assets", [])
    if not isinstance(assets, list) or any(
        not isinstance(asset, dict) or not asset.get("kind") for asset in assets
    ):
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical assets")
    if not any(asset["kind"] == "DATASET" for asset in assets):
        return None
    if (
        validate_schema("AssetSnapshotV1", source)
        or asset_source_hash(source) != source["sourceHash"]
    ):
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical source")
    return source


def pending_validation(job: "JobRow") -> str | None:
    """Only an absent attribute means no dependency.

    An explicit null or invalid ID indicates a corrupted assignment record and cannot be used to
    claim the test task directly.
    """
    if "validationJobId" not in job.required_capabilities:
        return None
    pending = job.required_capabilities["validationJobId"]
    if not isinstance(pending, str) or validate_schema("Id", pending):
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid validation dependency")
    return pending
