"""持久状态机把可信 Web 作出的审批决定与原 MCP 授权的实际提交分开，保留幂等状态和应用回执。"""

from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from hashlib import sha256
from hmac import compare_digest
from json import loads
from uuid import UUID, uuid4

from jsonschema import Draft202012Validator
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..contracts import canonical_bytes, validate_schema
from ..db import McpOperation, User, Workspace
from ..service import Problem, audit, lock_installation, stamp
from .mcp_operations import (
    ApprovalPolicy,
    BusinessOperation,
    EmployeeCall,
    JsonObject,
    StaleApproval,
)
from .workspace import WorkspaceRepository

_PENDING_TTL = timedelta(minutes=30)
_RECEIPT_TTL = timedelta(days=7)
AWAITING_APPROVAL = {"PENDING_APPROVAL", "APPROVED"}


@dataclass(frozen=True)
class ApprovalBinding:
    """保留已发布工具名和领域操作，绑定可收紧的输入契约，供旧请求在审批与提交时对照当前目录。"""

    name: str
    operation: BusinessOperation
    input_schema: JsonObject | None = None

    def accepts(self, args: JsonObject) -> bool:
        """按当前清单筛过的输入契约验证冻结参数，使节点只能处理能按原审批版本和现有约束解析的操作。"""
        return Draft202012Validator(self.input_schema or self.operation.input_schema).is_valid(args)


def _fingerprint(data: JsonObject) -> str:
    """对审批载荷的规范 JSON 字节计算摘要，使字段顺序变化时审批端仍能比对同一冻结载荷。"""
    return sha256(canonical_bytes(data)).hexdigest()


def _grant_key(call: EmployeeCall) -> str:
    """仅接受已绑定客户端的员工授权，并要求令牌用户与事务内员工相同，避免使用桌面授权指纹访问审批。"""
    if call.grant.client_id is None or call.grant.user_id != call.user.id:
        raise Problem(403, "MCP_GRANT_REQUIRED", "Original employee MCP authorization required")
    return call.grant.key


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
    return {
        "operationId": operation_id,
        "action": payload["action"],
        "status": status,
        "expiresAt": stamp(expires_at),
    }


def _view(row: McpOperation, status: str) -> JsonObject:
    result = approval_view(row.id, row.expires_at, row.payload, status)
    if status == "APPLIED":
        result["receipt"] = row.receipt
    return result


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
    return {
        "summary": payload["summary"],
        "diff": _safe_diff(payload["diff"]),
        "referenceIds": payload["referenceIds"],
    }


def _preview_view(row: McpOperation, status: str) -> JsonObject:
    return {**_view(row, status), **approval_preview_fields(row.payload)}


def require_approval_binding(
    bindings: Mapping[str, ApprovalBinding],
    tool_name: str,
    operation_name: str,
    contract_version: int,
    args: JsonObject,
) -> ApprovalBinding:
    binding = bindings.get(tool_name)
    if binding is None:
        raise _binding_unavailable()
    operation = binding.operation
    if (
        (operation.operation_id, operation.contract_version) != (operation_name, contract_version)
        or operation.effect != "approval"
        or not operation.mcp_eligible
        or operation.approval is None
        or not binding.accepts(args)
    ):
        raise _binding_unavailable()
    return binding


def decision_status(status: str, decision: str) -> str:
    if status == "APPROVED" and decision != "APPROVE":
        raise Problem(409, "OPERATION_ALREADY_DECIDED", "Operation was already approved")
    return "APPROVED" if decision == "APPROVE" else "REJECTED"


class ApprovalService:
    """调用方在安装锁内解析当前员工，审批服务使用调用方提供的事务，由调用方提交或统一回滚领域错误。"""

    def __init__(self, session: AsyncSession, bindings: Mapping[str, ApprovalBinding]):
        self.session = session
        self.bindings = bindings

    async def _clock(self) -> datetime:
        """读取 MySQL 的微秒级 UTC 时间计算审批与回执期限，使不同节点的判定不受各自系统时钟影响。"""
        observed: datetime = (
            await self.session.execute(text("SELECT UTC_TIMESTAMP(6)"))
        ).scalar_one()
        return observed

    async def _load(
        self,
        actor: User,
        workspace_id: str,
        operation_id: str,
        *,
        grant_key: str | None = None,
        update: bool = False,
    ) -> tuple[Workspace, McpOperation]:
        """先复核工作区成员资格，再限定审批属于当前员工和路径指定工作区，MCP 请求还须匹配原授权指纹。"""
        workspace, _ = await WorkspaceRepository(
            self.session, WorkspaceScope(workspace_id)
        ).authorize(actor)
        query = select(McpOperation).where(
            McpOperation.id == operation_id,
            McpOperation.workspace_id == workspace.id,
            McpOperation.employee_id == actor.id,
        )
        if grant_key is not None:
            query = query.where(McpOperation.grant_key == grant_key)
        if update:
            query = query.with_for_update()
        row = await self.session.scalar(query)
        if row is None:
            raise Problem(404, "OPERATION_NOT_FOUND", "Operation not found")
        return workspace, row

    async def prepare_operation(
        self, call: EmployeeCall, binding: ApprovalBinding, args: JsonObject, client_request_id: str
    ) -> JsonObject:
        """原授权家族内用请求标识重放相同输入，首次调用只冻结可审阅差异和领域基准，实际操作留待提交。"""
        operation = binding.operation
        policy = operation.approval
        if (
            operation.effect != "approval"
            or not operation.mcp_eligible
            or policy is None
            or self.bindings.get(binding.name) is not binding
        ):
            raise _binding_unavailable()
        if validate_schema("Id", client_request_id) or not binding.accepts(args):
            raise Problem(400, "INVALID_ARGUMENTS", "Arguments do not match the tool schema")
        client_request_id = str(UUID(client_request_id))
        await lock_installation(self.session)
        grant_key = _grant_key(call)
        workspace = args["workspaceId"]
        await operation.authorize(self.session, call.user, args)
        clock = await self._clock()
        # 将通过契约校验的参数转为规范字节，使同一输入可稳定去重，并让后续提交只依赖服务端冻结副本。
        frozen = canonical_bytes(args)
        input_hash = sha256(frozen).hexdigest()
        row = await self.session.scalar(
            select(McpOperation)
            .where(
                McpOperation.workspace_id == workspace,
                McpOperation.employee_id == call.user.id,
                McpOperation.grant_key == grant_key,
                McpOperation.tool_name == binding.name,
                McpOperation.client_request_id == client_request_id,
            )
            .with_for_update()
        )
        if row is not None:
            if not compare_digest(row.input_hash, input_hash):
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Request ID already has different input")
            self._reconcile_status(row, clock)
            return _preview_view(row, row.status)
        preview = await policy.preview(self.session, call, loads(frozen))
        payload = {
            "args": loads(frozen),
            "baseRevisions": preview.base_revisions,
            "action": preview.action,
            "summary": preview.summary,
            "diff": _safe_diff(preview.diff),
            "referenceIds": preview.reference_ids,
        }
        row = McpOperation(
            id=str(uuid4()),
            workspace_id=workspace,
            employee_id=call.user.id,
            grant_key=grant_key,
            tool_name=binding.name,
            operation_name=operation.operation_id,
            contract_version=operation.contract_version,
            client_request_id=client_request_id,
            input_hash=input_hash,
            payload_hash=_fingerprint(payload),
            payload=payload,
            status="PENDING_APPROVAL",
            created_at=clock,
            expires_at=clock + _PENDING_TTL,
        )
        self.session.add(row)
        audit(self.session, "mcp.operation_prepared", call.user.id, row.id, workspace_id=workspace)
        return _preview_view(row, row.status)

    def _reconcile_status(
        self, row: McpOperation, clock: datetime
    ) -> tuple[str, ApprovalBinding | None]:
        """以数据库时钟维护到期边界，局部清单缺少绑定时保留共享状态，永久下线的待办沿用原到期时间。"""
        status = approval_status(row.status, row.expires_at, row.applied_at, clock)
        binding = (
            require_approval_binding(
                self.bindings,
                row.tool_name,
                row.operation_name,
                row.contract_version,
                row.payload["args"],
            )
            if status in AWAITING_APPROVAL
            else None
        )
        row.status = status
        return status, binding

    async def get_operation(
        self, call: EmployeeCall, workspace_id: str, operation_id: str
    ) -> JsonObject:
        """按原授权读取审批并持久化到期状态，已经应用的操作可在回执保留期内跨目录变更读取。"""
        await lock_installation(self.session)
        _, row = await self._load(
            call.user, workspace_id, operation_id, grant_key=_grant_key(call), update=True
        )
        status, _ = self._reconcile_status(row, await self._clock())
        return _view(row, status)

    async def review_operation(
        self, actor: User, workspace_id: str, operation_id: str
    ) -> JsonObject:
        """向原提交人的 Web 会话提供脱敏差异和审批摘要，等候决定时复核领域权限，返回载荷摘要供确认绑定。"""
        await lock_installation(self.session)
        workspace, row = await self._load(actor, workspace_id, operation_id, update=True)
        status, binding = self._reconcile_status(row, await self._clock())
        if binding is not None:
            await binding.operation.authorize(self.session, actor, row.payload["args"])
        return {
            **_preview_view(row, status),
            "payloadHash": row.payload_hash,
            "workspaceId": workspace.id,
            "workspaceName": workspace.name,
            "workspaceKey": workspace.key,
        }

    async def decide_operation(
        self, actor: User, workspace_id: str, operation_id: str, decision: str, payload_hash: str
    ) -> JsonObject:
        """核对浏览器确认的冻结载荷摘要和当前权限后记录审批决定，批准状态只供随后原授权的提交请求使用。"""
        if decision not in {"APPROVE", "REJECT"} or validate_schema("Sha256", payload_hash):
            raise Problem(400, "INVALID_ARGUMENTS", "Invalid operation decision")
        await lock_installation(self.session)
        _, row = await self._load(actor, workspace_id, operation_id, update=True)
        if not compare_digest(row.payload_hash, payload_hash):
            raise Problem(409, "OPERATION_STALE", "Operation summary has changed")
        clock = await self._clock()
        status, binding = self._reconcile_status(row, clock)
        if binding is None:
            return _view(row, status)
        await binding.operation.authorize(self.session, actor, row.payload["args"])
        next_status = decision_status(status, decision)
        if next_status == status:
            return _view(row, status)
        row.status = next_status
        row.decided_at = clock
        audit(
            self.session,
            "mcp.operation_" + row.status.lower(),
            actor.id,
            row.id,
            workspace_id=workspace_id,
        )
        return _view(row, row.status)

    async def commit_operation(
        self, call: EmployeeCall, workspace_id: str, operation_id: str
    ) -> JsonObject:
        """在同一事务内执行领域变更、校验并保存回执，再标记审批已应用，任意失败由调用方回滚整笔事务。"""
        await lock_installation(self.session)
        _, row = await self._load(
            call.user, workspace_id, operation_id, grant_key=_grant_key(call), update=True
        )
        status, binding = self._reconcile_status(row, await self._clock())
        if binding is None:
            return _view(row, status)
        operation = binding.operation
        args = row.payload["args"]
        await operation.authorize(self.session, call.user, args)
        if status == "PENDING_APPROVAL":
            return _view(row, status)
        policy = operation.approval
        assert isinstance(policy, ApprovalPolicy)
        base = row.payload["baseRevisions"]
        try:
            current = await policy.is_current(self.session, call, args, base)
        except StaleApproval as stale:
            row.status = "STALE"
            return {
                **_view(row, row.status),
                "staleCode": stale.code,
                "staleMessage": stale.message,
            }
        if not current:
            row.status = "STALE"
            return _view(row, row.status)
        result = await operation.execute(
            self.session, replace(call, operation_id=row.id, approval_base=base), args
        )
        receipt = {key: result[key] for key in policy.receipt_schema["properties"] if key in result}
        if not Draft202012Validator(policy.receipt_schema).is_valid(receipt):
            raise Problem(500, "UNAVAILABLE", "Operation receipt is unavailable")
        row.receipt = receipt
        row.applied_at = await self._clock()
        row.status = "APPLIED"
        audit(
            self.session, "mcp.operation_applied", call.user.id, row.id, workspace_id=workspace_id
        )
        return _view(row, row.status)
