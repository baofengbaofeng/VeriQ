"""持久状态机把可信 Web 作出的审批决定与原 MCP 授权的实际提交分开，保留幂等状态和应用回执。"""

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256

from jsonschema import Draft202012Validator

from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.mcp_api.operations import ApprovalPreview, JsonObject, OrmApprovalOperation

PENDING_TTL = timedelta(minutes=30)
_RECEIPT_TTL = timedelta(days=7)
AWAITING_APPROVAL = {"PENDING_APPROVAL", "APPROVED"}


@dataclass(frozen=True)
class ApprovalBinding:
    """保留已发布工具名和领域操作，绑定可收紧的输入契约，供旧请求在审批与提交时对照当前目录。"""

    name: str
    operation: OrmApprovalOperation
    input_schema: JsonObject | None = None

    def accepts(self, args: JsonObject) -> bool:
        """按当前清单筛过的输入契约验证冻结参数，使节点只能处理能按原审批版本和现有约束解析的操作。"""
        return Draft202012Validator(self.input_schema or self.operation.input_schema).is_valid(args)


def approval_fingerprint(data: JsonObject) -> str:
    """对审批载荷的规范 JSON 字节计算摘要，使字段顺序变化时审批端仍能比对同一冻结载荷。"""
    return sha256(canonical_bytes(data)).hexdigest()


def _binding_unavailable() -> Problem:
    return Problem(
        503, "OPERATION_BINDING_UNAVAILABLE", "No compatible approval binding on this instance"
    )


def approval_status(
    status: str, expires_at: datetime, applied_at: datetime | None, clock: datetime
) -> str:
    """待定或已批准的请求以预览到期时间为准，已应用操作则从实际提交时间单独计算回执保留期。"""
    if status == "APPLIED":
        if applied_at is None or applied_at + _RECEIPT_TTL <= clock:
            raise Problem(410, "OPERATION_EXPIRED", "Operation receipt has expired")
    elif status in AWAITING_APPROVAL and expires_at <= clock:
        return "EXPIRED"
    return status


def approval_view(
    operation_id: str, expires_at: datetime, payload: JsonObject, status: str
) -> JsonObject:
    """从已冻结记录投影操作编号、动作、当前状态及预览有效期，供网页和协议共享同一公开状态。"""
    return {
        "operationId": operation_id,
        "action": payload["action"],
        "status": status,
        "expiresAt": stamp(expires_at),
    }


def _safe_diff(changes: list[JsonObject]) -> list[JsonObject]:
    """差异记录只允许固定字段，标记遮蔽时丢弃变更前后的值，使冻结记录和两端预览均只保留安全字段。"""
    result = []
    for change in changes:
        if change.keys() - {"path", "changeType", "redacted", "before", "after"}:
            raise Problem(500, "UNAVAILABLE", "Operation returned an invalid change summary")
        result.append(
            {
                k: v
                for k, v in change.items()
                if not change.get("redacted") or k not in {"before", "after"}
            }
        )
    return result


def approval_preview_fields(payload: JsonObject) -> JsonObject:
    """读取冻结载荷中的摘要及公开引用，按差异契约过滤已标记脱敏的变更，供操作审阅界面使用。"""
    return {
        "summary": payload["summary"],
        "diff": _safe_diff(payload["diff"]),
        "referenceIds": payload["referenceIds"],
    }


def approval_payload(args: JsonObject, preview: ApprovalPreview) -> JsonObject:
    """冻结已经校验的参数、领域基准和脱敏差异，网页决定及应用都从这个载荷恢复原审阅内容。"""
    return {
        "args": args,
        "baseRevisions": preview.base_revisions,
        "action": preview.action,
        "summary": preview.summary,
        "diff": _safe_diff(preview.diff),
        "referenceIds": preview.reference_ids,
    }


def require_approval_binding(
    bindings: Mapping[str, ApprovalBinding],
    tool_name: str,
    operation_name: str,
    contract_version: int,
    args: JsonObject,
) -> ApprovalBinding:
    """将已冻结的工具、操作版本与参数对照当前批准目录，请求仅在适用绑定和输入契约仍有效时继续。"""
    binding = bindings.get(tool_name)
    if binding is None:
        raise _binding_unavailable()
    operation = binding.operation
    if (
        (operation.operation_id, operation.contract_version) != (operation_name, contract_version)
        or not operation.mcp_eligible
        or not binding.accepts(args)
    ):
        raise _binding_unavailable()
    return binding


def decision_status(status: str, decision: str) -> str:
    """把有效决定映射为批准或拒绝状态，重复批准保留原状态，已批准操作改为拒绝时报告冲突。"""
    if status == "APPROVED" and decision != "APPROVE":
        raise Problem(409, "OPERATION_ALREADY_DECIDED", "Operation was already approved")
    return "APPROVED" if decision == "APPROVE" else "REJECTED"
