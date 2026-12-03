"""工作区内完整冻结源仅供服务端保存，联网任务采用剔除静态行的独立投影，编译回执仍以原始版本摘要为准。"""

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
    """从冻结的角色键和适配器版本对确定浏览器认证要求，其他角色的认证配置不得改变本次证据通道。"""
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
    """从冻结用例识别数据集版本、命名查询和浏览器单点登录，任一存在即要求结构化脱敏证据。"""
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
    """以已绑定的冻结用例及来源生成受保护事件的步骤和断言范围，没有验证通过的来源时保留空的允许范围。"""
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
    # 只从服务器保留的 CASE 及其明确引用的资产生成出现位置；上传的展示元数据不能提供任何可写标识。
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
        # 无效或不完整的冻结关联只留下封闭的协议状态，任何步骤、断言或观察器事实均会在落库前被拒绝。
        pass
    return ctx


def protected_occurrences(
    source: dict[str, Any],
    case_id: str,
    subject: dict[str, Any],
    *,
    http_assertions: dict[tuple[str, str], str] | None = None,
) -> tuple[dict[str, set[str]], dict[tuple[str, str], tuple[str, str]]]:
    """以编译器相同的展开路径和预算遍历单个真实 CASE；逐层校验引用种类并继承模板的 WARN。"""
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

    def wire(path: str) -> str:
        return "v_" + sha256(path.encode("utf-8")).hexdigest()

    def uses_matrix(value: object, fields: set[str]) -> bool:
        if isinstance(value, dict):
            return any(uses_matrix(v, fields) for v in value.values())
        if isinstance(value, list):
            return any(uses_matrix(v, fields) for v in value)
        pattern = r"\{\{data\.([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z_][A-Za-z0-9_]*)*\}\}"
        return isinstance(value, str) and any(key in fields for key in re.findall(pattern, value))

    def scoped(fields: set[str], parameters: dict[str, Any]) -> set[str]:
        return (fields - parameters.keys()) | {
            key for key, value in parameters.items() if uses_matrix(value, fields)
        }

    def collect_assertions(
        items: list[dict[str, Any]],
        parent: str,
        step_id: str,
        fields: set[str],
        depth: int = 0,
        warn: bool = False,
    ) -> None:
        nonlocal count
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
                    scoped(fields, item.get("parameters", {})),
                    depth + 1,
                    severity == "WARN",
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
                    http_assertions[step_id, wire(path)] = vid
            elif item["type"] != "responseSchema" and uses_matrix(item.get("expected"), fields):
                label = "DATASET:" + subject["datasetVersionId"]
            assertions[step_id, wire(path)] = (label, severity)

    def collect_steps(
        items: list[dict[str, Any]], parent: str, fields: set[str], depth: int = 0
    ) -> None:
        for index, step in enumerate(items):
            if depth > 5 or len(steps) >= 500:
                raise ValueError("EXPANDED_STEP_LIMIT")
            path = f"{parent}/{index}"
            step_id = wire(path)
            steps[step_id] = {o["id"] for o in step.get("observers", [])}
            for stage in ["beforeAssertions", "afterAssertions"]:
                collect_assertions(step.get(stage, []), path + "/" + stage, step_id, fields)
            if step["action"] == "callFlow":
                collect_steps(
                    document(step["versionId"], "FLOW")["steps"],
                    path + "/flow",
                    scoped(fields, step.get("parameters", {})),
                    depth + 1,
                )

    matrix = (
        document(subject["datasetVersionId"], "DATASET") if subject.get("datasetVersionId") else {}
    )
    fields = set(matrix.get("fields", matrix.get("columns", {})))
    case_path = f"/assets/{versions[case_id][0]}/document"
    for path, items in case_step_lists(document(case_id, "CASE")):
        collect_steps(items, f"{case_path}/{path}", fields)
    return steps, assertions


def protected_event(ctx: dict[str, Any], event: dict[str, Any]) -> bool:
    """受保护事件只接收固定字段和已编译的出现位置，错误码同 SDK 写前归约保持封闭。"""
    payload: dict[str, Any] = event["payload"]
    kind = event["type"]
    step_id, assertion_id = event.get("stepId"), event.get("assertionId")
    if (
        ("stepId" in event)
        != (kind in {"STEP_STARTED", "STEP_FINISHED", "ASSERTION_RESULT", "OBSERVER_RESULT"})
        or ("assertionId" in event) != (kind == "ASSERTION_RESULT")
        or ("stepId" in event and step_id not in ctx["steps"])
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
    if kind == "OBSERVER_RESULT":
        return not payload["requests"] and payload["observerId"] in ctx["steps"][step_id]
    if kind == "ATTEMPT_STARTED":
        # 调用方已验证 ExecutionEventV1。启动版本是有界版本号，不参与冻结引擎与素材身份的核验。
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
    """对约定传递的对象使用跨语言规范编码计算摘要，树行在此之前已按矩阵语义去掉与执行无关的排序字段。"""
    return sha256(canonical_bytes(value)).hexdigest()


def http_capabilities(source: dict[str, Any]) -> dict[str, Any]:
    """编译必须重建整个不可变闭包，因而包含 HTTP 定义的套件在验证及各执行变体均要求新版引擎的双组件能力。"""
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
    """数据资产保留版本、声明与双重摘要，顺序沿用冻结快照以便还原；没有数据集的旧任务可以继续按原契约读取。"""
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
    """矩阵只给执行目录保留行键与行摘要，别名独立锁定版本；源中包含其它套件变体的数据时也启用联网格式。"""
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
    """验证任务的同组键同时绑定原发布验证、实际触发者和计划；功能升级会生成独立键，重试代次则属于原组。"""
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
    """首代直接使用组键，之后每次失败重试都有自己的持久键，创建与历史溯源核查必须采用相同规则。"""
    return checksum({"group": group, "generation": generation}) if generation else group


def required_revalidation(
    source: dict[str, Any], bundle: dict[str, Any], capabilities: dict[str, Any]
) -> dict[str, Any] | None:
    """比对原始与投影源摘要及已批准协议能力，来源一致但旧制品仍需联网重校验时返回所需能力。"""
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
    """按原始源的验证目标确定编译根，旧源省略目标时只接受唯一套件根或当前用例作为独立编译根。"""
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
    """以数据库用例版本为锚从原数组取冻结条目，先核对用例和执行轴，再核对条目覆盖或用例默认矩阵版本。"""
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
        # 独立用例沿用默认矩阵和角色，历史多用例执行记录中的非零序号无须映射到单条根的局部位置。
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
    """携带冻结数据通道所需的用例身份，连接工作区、运行、用例版本与服务端保留的原始快照。"""

    id: str
    workspace_id: str
    run_id: str
    case_version_id: str
    source_snapshot_hash: str


async def assigned_http_dataset(
    workspace_id: str,
    run_id: str | None,
    environment_id: str | None,
    version_id: str,
    case: FrozenDatasetCase | None,
    subject: dict[str, Any],
    load_source: Callable[[str], Awaitable[dict[str, Any]]],
) -> dict[str, Any]:
    """从当前冻结用例的命名绑定恢复 HTTP 数据集定义，核对工作区、运行、原始闭包摘要及环境版本。"""
    denied = Problem(403, "DATASET_NOT_ASSIGNED", "Dataset is not assigned to this Attempt")
    if (
        not case
        or case.workspace_id != workspace_id
        or case.run_id != run_id
        or subject.get("schemaVersion") != "2.0"
        or case.id != subject.get("caseExecutionId")
        or case.case_version_id != subject.get("caseVersionId")
        or subject.get("runId") != run_id
        or subject.get("workspaceId") != workspace_id
        or version_id not in subject.get("datasetBindings", {}).values()
    ):
        raise denied
    source = await load_source(case.source_snapshot_hash)
    versions = {asset["versionId"]: asset for asset in source["assets"]}
    owner = versions.get(case.case_version_id, {})
    asset = versions.get(version_id, {})
    document = asset.get("document")
    if (
        asset_source_hash(source) != subject.get("assetSourceHash")
        or source.get("workspaceId") != workspace_id
        or owner.get("kind") != "CASE"
        or case.case_version_id not in source.get("entryCaseVersionIds", [])
        or owner["document"].get("datasetBindings") != subject["datasetBindings"]
        or asset.get("kind") != "DATASET"
        or not isinstance(document, dict)
        or document.get("source", {}).get("kind") != "HTTP"
        or checksum({"kind": "DATASET", "document": document}) != asset["sha256"]
        or subject.get("environmentVersionId") != environment_id
    ):
        raise denied
    return document


async def static_dataset_content(
    workspace_id: str,
    kind: str,
    capabilities: dict[str, Any],
    snapshot_hash: str,
    selection: dict[str, Any],
    *,
    load_artifact: Callable[[str], Awaitable[bytes]],
    load_case: Callable[[], Awaitable[FrozenDatasetCase | None]],
) -> bytes:
    """核对冻结工作区与源摘要，依验证源、数据版本或矩阵行选择返回经过独立摘要校验的规范字节。"""
    denied = Problem(403, "DATASET_NOT_ASSIGNED", "Dataset selection is not assigned to Attempt")
    subject = json.loads(await load_artifact(snapshot_hash))
    if subject.get("workspaceId") != workspace_id:
        raise denied
    mode = selection["selection"]
    if kind == "VALIDATE" and mode == "VALIDATION_SOURCE" and capabilities.get("connectedDatasets"):
        if asset_source_hash(subject) != subject["sourceHash"]:
            raise Problem(409, "SOURCE_HASH_MISMATCH", "Frozen validation source differs")
        return canonical_bytes(subject)
    if kind != "TEST" or mode == "VALIDATION_SOURCE" or subject.get("schemaVersion") != "2.0":
        raise denied
    case = await load_case()
    if not case or case.workspace_id != workspace_id or case.id != subject["caseExecutionId"]:
        raise denied
    source = json.loads(await load_artifact(case.source_snapshot_hash))
    if (
        source["workspaceId"] != case.workspace_id
        or asset_source_hash(source) != subject["assetSourceHash"]
    ):
        raise denied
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
    doc = asset["document"]
    if asset["sha256"] != checksum({"kind": "DATASET", "document": doc}):
        raise Problem(409, "DATASET_HASH_MISMATCH", "Frozen dataset differs")
    if doc.get("source", {}).get("kind") == "HTTP" and (
        mode != "DATASET" or capabilities.get("httpDatasets") != "1.0"
    ):
        raise denied
    if mode == "DATASET":
        return canonical_bytes(doc)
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
    return canonical_bytes(selected)




def historical_dataset_source(source: dict[str, Any]) -> dict[str, Any] | None:
    """识别历史快照中的完整数据集，发现数据集时校验源结构和摘要，交由联网再验证决定是否下载。"""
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
    """只有未携带属性才表示没有依赖；显式空值或不合法标识说明分配记录损坏，不能据此直接领取测试任务。"""
    if "validationJobId" not in job.required_capabilities:
        return None
    pending = job.required_capabilities["validationJobId"]
    if not isinstance(pending, str) or validate_schema("Id", pending):
        raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid validation dependency")
    return pending
