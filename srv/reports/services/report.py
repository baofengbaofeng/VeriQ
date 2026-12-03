"""
报告服务在 Workspace 授权下读取 Run 与 Attempt 的事件和产物元数据，供报告和审计使用。

在线投影使用 redact 递归脱敏，离线事件只提供结构字段，offline_report 保留保守的正式门禁。
下载 Trace 等受限产物的原始字节，另须 Workspace 的 MANAGE_ENVIRONMENT 权限和精确 Attempt 关联。
"""

from __future__ import annotations

import base64
from typing import TYPE_CHECKING, Any
from urllib.parse import quote


from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.problem import Problem

if TYPE_CHECKING:
    from srv.execution.models import AttemptRow, CaseExecutionRow, RunRow
    from srv.reports.models import OfflineAttemptRow, OfflineImportRow

OFFLINE_GATE = {"passed": False, "reasons": ["OFFLINE_IMPORT", "RESULT_AUTHENTICITY_UNVERIFIED"]}


SENSITIVE = {
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "cleanuptoken",
    "x-veriq-lease-token",
    "x-veriq-fencing-token",
    "password",
    "token",
    "storagestate",
}


def protected_string_variants(secrets: set[str]) -> list[str]:
    """列出模型和报告需要共同识别的秘密表示，长形式优先匹配，避免只替换重叠编码中较短的一部分。"""
    return sorted(
        {
            v
            for s in secrets
            for v in (s, quote(s, safe=""), base64.b64encode(s.encode()).decode())
            if v
        },
        key=len,
        reverse=True,
    )


def redact(value: Any, secrets: set[str], *, dynamic_keys: bool = True) -> Any:
    """递归脱敏结构中的秘密字符串与动态键，避免报告响应泄露凭据材料，redact 遵守本文件边界，失败返回稳定 Problem。
    redact 处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载 Trace。
    """
    protected = protected_string_variants(secrets)

    def visit(item: Any) -> Any:
        if isinstance(item, str):
            for secret in protected:
                item = item.replace(secret, "[REDACTED]")
            return item
        if isinstance(item, list):
            return [visit(v) for v in item]
        if isinstance(item, dict):
            # 动态 JSON 对象的任一键命中受保护值时，整对象都替换为 [REDACTED]，避免逐个改写键名
            # 时合并不同成员，或撞上已经存在的字面键 [REDACTED]。
            if dynamic_keys and any(secret in k for k in item for secret in protected):
                return "[REDACTED]"
            if str(item.get("name", "")).lower() in SENSITIVE and "value" in item:
                item = {**item, "value": "[REDACTED]"}
            return {
                k: "[REDACTED]" if k.lower() in SENSITIVE else visit(v) for k, v in item.items()
            }
        return item

    return visit(value)


def combined_gate(run: RunRow, gates: list[dict[str, Any]]) -> dict[str, Any]:
    """完整报告与交互报告头按同一规则合并尝试门禁，使无执行记录与运行未通过时的原因在两处一致。"""
    reasons = sorted({reason for item in gates for reason in item["reasons"]})
    if run.outcome != "PASSED":
        reasons.append("RUN_NOT_PASSED")
    if not gates:
        reasons.append("NO_EXECUTION")
    return {"passed": not reasons, "reasons": reasons}


def case_report_entry(
    case: CaseExecutionRow, case_id: str, attempts: list[dict[str, Any]]
) -> dict[str, Any]:
    """同一用例字段和按尝试序号的稳定顺序用于所有读取入口。"""
    return {
        "id": case_id,
        "caseVersionId": case.case_version_id,
        "state": case.state,
        "outcome": case.outcome,
        "provenance": case.provenance,
        "attempts": sorted(attempts, key=lambda attempt: attempt["attemptNo"]),
    }


def online_attempt_report_entry(
    attempt: AttemptRow,
    attempt_id: str,
    at_execution: dict[str, Any],
    current: dict[str, Any],
    compensations: list[dict[str, Any]],
) -> dict[str, Any]:
    """只投影报告允许的在线事实及已计算的两道门禁。"""
    facts = {
        key: value
        for key, value in attempt.facts.items()
        if key
        in {
            "outcome",
            "business",
            "cleanup",
            "evidence",
            "errorCode",
            "retryReasonCode",
            "diagnostics",
            "processStopped",
            "processStopScope",
        }
    }
    return {
        "id": attempt_id,
        "attemptNo": attempt.attempt_no,
        "runtimeId": attempt.runtime_id,
        "phase": attempt.phase,
        "outcome": attempt.outcome,
        "facts": facts,
        "createdAt": stamp(attempt.created_at),
        "activatedAt": stamp(attempt.activated_at) if attempt.activated_at else None,
        "finishedAt": stamp(attempt.finished_at) if attempt.finished_at else None,
        "lastSequence": attempt.last_sequence,
        "provenance": attempt.execution_provenance,
        "gateAtExecution": at_execution,
        "gateNow": current,
        "compensations": compensations,
    }


def offline_attempt_report_entry(
    attempt: OfflineAttemptRow,
    attempt_id: str,
    imported: OfflineImportRow,
) -> dict[str, Any]:
    """保留导入事实及来源，不将离线完成状态提升为正式门禁。"""
    return {
        "id": attempt_id,
        "attemptNo": attempt.attempt_no,
        "runtimeId": None,
        "phase": "FINISHED",
        "outcome": attempt.outcome,
        "facts": attempt.facts,
        "createdAt": stamp(imported.created_at),
        "activatedAt": None,
        "finishedAt": stamp(imported.created_at),
        "lastSequence": attempt.document["lastSequence"],
        "provenance": {
            "source": "OFFLINE_IMPORT",
            "declared": imported.declared,
            "verified": imported.verified,
        },
        "gateAtExecution": OFFLINE_GATE,
        "gateNow": OFFLINE_GATE,
        "compensations": [],
    }


def project_offline_history(
    rows: list[dict[str, Any]],
    attempt_id: str,
    after: int,
    limit: int = 100,
    byte_budget: int = 1024 * 1024,
) -> dict[str, Any]:
    """离线事件只提供已入库的有界结构与原有事件位置。"""
    offline_items: list[dict[str, Any]] = []
    total = 0
    for event in rows[:limit]:
        # 服务端无法获知离线本地库的凭据值，导入历史通过授权与保留期检查后只投影白名单内的结构事实，
        # 显式标记 valuesAvailable=False，返回时使用服务端保存的离线 Attempt ID。
        payload = {
            k: v
            for k, v in event["payload"].items()
            if k
            in {
                "status",
                "durationMs",
                "severity",
                "cleanupStatus",
                "outcome",
                "observerId",
                "code",
            }
        }
        item = {
            **event,
            "attemptId": attempt_id,
            "payload": payload,
            "valuesAvailable": False,
        }
        size = len(canonical_bytes(item))
        if offline_items and total + size > byte_budget:
            break
        offline_items.append(item)
        total += size
    return {
        "items": offline_items,
        "nextSequence": offline_items[-1]["sequence"] if offline_items else after,
        "hasMore": len(rows) > len(offline_items),
    }


def project_online_history(
    rows: list[dict[str, Any]],
    secrets: set[str],
    available: bool,
    after: int,
    limit: int = 100,
    byte_budget: int = 1024 * 1024,
) -> dict[str, Any]:
    """普通查询与报告流共享事件脱敏、字节上限和恢复位置。"""
    items: list[dict[str, Any]] = []
    total_bytes = 0
    for e in rows[:limit]:
        payload = e["payload"]
        if e["type"] in {"LOG", "ARTIFACT_CREATED", "VARIABLE_EXTRACTED"}:
            payload = {"withheld": True}
        elif not available:
            payload = {
                k: v
                for k, v in payload.items()
                if k in {"status", "durationMs", "severity", "cleanupStatus", "outcome"}
                or (k == "browserVersion" and e["type"] == "ATTEMPT_STARTED")
            }
        elif e["type"] == "ASSERTION_RESULT":
            payload = {
                **payload,
                "expected": redact(payload["expected"], secrets),
                "actual": {
                    **payload["actual"],
                    **(
                        {"value": redact(payload["actual"]["value"], secrets)}
                        if "value" in payload["actual"]
                        else {}
                    ),
                },
            }
        # 断言的 expected 和存在时的 actual.value 是 JsonValue，可能含响应选定的动态键，须先脱敏。
        # 事件信封、payload 和 ActualValue 的外层键由协议定义，处理外层时保留原键。
        item = redact(
            {**e, "payload": payload, "valuesAvailable": available},
            secrets,
            dynamic_keys=False,
        )
        authentication = e["payload"].get("authentication")
        if (
            e["type"] == "ATTEMPT_FINISHED"
            and authentication
            and not validate_schema("BrowserSsoResultV1", authentication)
        ):
            # 认证阶段、结果、错误码和耗时均为有界协议值，不依赖凭据可读，也不受凭据碰巧等于枚举值的影响。
            item["payload"]["authentication"] = authentication
        size = len(canonical_bytes(item))
        if items and total_bytes + size > byte_budget:
            break
        items.append(item)
        total_bytes += size
    return {
        "items": items,
        "nextSequence": items[-1]["sequence"] if items else after,
        "hasMore": len(rows) > len(items),
    }


def display_environment(
    snapshot: dict[str, Any], secrets: set[str], available: bool
) -> dict[str, Any]:
    """从派发快照只投影展示所需且可以安全披露的环境字段。"""
    environment = {k: snapshot[k] for k in ["browser", "environmentVersionId"] if k in snapshot}
    environment.update(
        {
            k: v
            for k, v in snapshot.get("environment", {}).items()
            if k in {"baseURL", "apiBaseURL", "locale", "timezone"}
        }
    )
    result: dict[str, Any] = {
        "display": None,
        "metadataStatus": "ABSENT",
        "environment": redact(environment, secrets, dynamic_keys=False) if available else {},
    }
    return result


def display_case(display: dict[str, Any], case_version_id: str) -> dict[str, Any] | None:
    """校验唯一用例标识并选择匹配当前冻结版本的展示数据。"""
    if validate_schema("ReportDisplayV1", display) or len(
        {c["caseVersionId"] for c in display["cases"]}
    ) != len(display["cases"]):
        raise Problem(409, "INVALID_REPORT_DISPLAY", "Report display metadata is invalid")
    selected = next((c for c in display["cases"] if c["caseVersionId"] == case_version_id), None)
    return selected


def display_labels(
    result: dict[str, Any], selected: dict[str, Any], expected: dict[str, Any], secrets: set[str]
) -> dict[str, Any]:
    """在脱敏前要求显示标签与已编译计划的身份、顺序、树和观察器完全一致。"""
    plan = next(
        (c for c in expected["cases"] if c["caseVersionId"] == selected["caseVersionId"]), None
    )
    steps = selected["steps"]
    if not plan or len({s["id"] for s in steps}) != len(steps) or len(steps) != len(plan["steps"]):
        raise Problem(409, "INVALID_REPORT_DISPLAY", "Report steps differ from expected plan")
    for actual, planned in zip(steps, plan["steps"], strict=True):
        if (
            any(actual.get(k) != planned.get(k) for k in ["id", "order", "parentId", "phase"])
            or len({a["id"] for a in actual["assertions"]}) != len(actual["assertions"])
            or {a["id"] for a in actual["assertions"]} != {a["id"] for a in planned["assertions"]}
            or [o["id"] for o in actual["observers"]] != planned["observers"]
        ):
            raise Problem(
                409, "INVALID_REPORT_DISPLAY", "Report labels do not match expected execution"
            )
    projected = redact(selected, secrets, dynamic_keys=False)
    if validate_schema("ReportDisplayV1", {"schemaVersion": "1.0", "cases": [projected]}):
        return {**result, "metadataStatus": "REDACTED"}
    return {**result, "display": projected, "metadataStatus": "AVAILABLE"}
