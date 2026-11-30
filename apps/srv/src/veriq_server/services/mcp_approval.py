"""可信 Web 审批与 MCP 原授权提交共用的持久状态机。"""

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
_WAITING = {"PENDING_APPROVAL", "APPROVED"}


@dataclass(frozen=True)
class ApprovalBinding:
    """一个已发布审批工具的稳定名称和领域契约。"""

    name: str
    operation: BusinessOperation
    input_schema: JsonObject | None = None

    def accepts(self, args: JsonObject) -> bool:
        """发布清单收紧参数后，冻结在旧目录中的请求必须重新预览。"""
        return Draft202012Validator(self.input_schema or self.operation.input_schema).is_valid(args)


def _fingerprint(data: JsonObject) -> str:
    """计算与 JSON 字段顺序无关的规范摘要。"""
    return sha256(canonical_bytes(data)).hexdigest()


def _grant_key(call: EmployeeCall) -> str:
    """仅接受已经验证的 MCP 员工授权，避免桌面或其他协议的授权指纹进入审批。"""
    if call.grant.client_id is None or call.grant.user_id != call.user.id:
        raise Problem(403, "MCP_GRANT_REQUIRED", "Original employee MCP authorization required")
    return call.grant.key


def _status(row: McpOperation, clock: datetime) -> str:
    """待审批的有效期与应用后回执的有效期分别计算。"""
    if row.status == "APPLIED":
        if row.applied_at is None or row.applied_at + _RECEIPT_TTL <= clock:
            raise Problem(410, "OPERATION_EXPIRED", "Operation receipt has expired")
    elif row.status in _WAITING and row.expires_at <= clock:
        return "EXPIRED"
    return row.status


def _view(row: McpOperation, status: str) -> JsonObject:
    result = {
        "operationId": row.id,
        "action": row.payload["action"],
        "status": status,
        "expiresAt": stamp(row.expires_at),
    }
    if status == "APPLIED":
        result["receipt"] = row.receipt
    return result


def _safe_diff(changes: list[JsonObject]) -> list[JsonObject]:
    """遮蔽标记同时约束存储和两个响应，原值无需进入审阅记录。"""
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


def _preview_view(row: McpOperation, status: str) -> JsonObject:
    return {
        **_view(row, status),
        "summary": row.payload["summary"],
        "diff": _safe_diff(row.payload["diff"]),
        "referenceIds": row.payload["referenceIds"],
    }


class ApprovalService:
    """调用方在安装锁内解析当前身份，并负责提交边界和业务失败回滚。"""

    def __init__(self, session: AsyncSession, bindings: Mapping[str, ApprovalBinding]):
        self.session = session
        self.bindings = bindings

    async def _clock(self) -> datetime:
        """不同服务节点使用相同的 MySQL UTC 时钟来计算审批和回执期限。"""
        observed: datetime = (
            await self.session.execute(text("SELECT UTC_TIMESTAMP(6)"))
        ).scalar_one()
        return observed

    def _binding(self, row: McpOperation) -> ApprovalBinding | None:
        binding = self.bindings.get(row.tool_name)
        if binding is None:
            return None
        operation = binding.operation
        if (
            operation.operation_id != row.operation_name
            or operation.contract_version != row.contract_version
            or operation.effect != "approval"
            or not operation.mcp_eligible
            or operation.approval is None
            or not binding.accepts(row.payload["args"])
        ):
            return None
        return binding

    async def _load(
        self,
        actor: User,
        workspace_id: str,
        operation_id: str,
        *,
        grant_key: str | None = None,
        update: bool = False,
    ) -> tuple[Workspace, McpOperation]:
        """校验当前成员、原提交人及路径域。MCP 入口附加原授权指纹约束。"""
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
        """原授权范围内重放相同输入，首次请求只固定预览和基准。"""
        operation = binding.operation
        policy = operation.approval
        if (
            operation.effect != "approval"
            or not operation.mcp_eligible
            or policy is None
            or self.bindings.get(binding.name) is not binding
        ):
            raise Problem(409, "OPERATION_STALE", "Operation binding is unavailable")
        if validate_schema("Id", client_request_id) or not binding.accepts(args):
            raise Problem(400, "INVALID_ARGUMENTS", "Arguments do not match the tool schema")
        client_request_id = str(UUID(client_request_id))
        await lock_installation(self.session)
        grant_key = _grant_key(call)
        workspace = args["workspaceId"]
        await operation.authorize(self.session, call.user, args)
        clock = await self._clock()
        # 按已验证的规范字节冻结输入，回执处理仅使用服务端存储值。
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
            return _preview_view(row, self._reconcile_status(row, clock))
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

    def _reconcile_status(self, row: McpOperation, clock: datetime) -> str:
        status = _status(row, clock)
        if status in _WAITING and self._binding(row) is None:
            status = "STALE"
        row.status = status
        return status

    async def get_operation(
        self, call: EmployeeCall, workspace_id: str, operation_id: str
    ) -> JsonObject:
        """查询有效状态，已应用回执独立于后续目录变更。"""
        await lock_installation(self.session)
        _, row = await self._load(
            call.user, workspace_id, operation_id, grant_key=_grant_key(call), update=True
        )
        return _view(row, self._reconcile_status(row, await self._clock()))

    async def review_operation(
        self, actor: User, workspace_id: str, operation_id: str
    ) -> JsonObject:
        """Web 仅展示原提交人的服务端差异、安全摘要和摘要指纹。"""
        await lock_installation(self.session)
        workspace, row = await self._load(actor, workspace_id, operation_id, update=True)
        status = self._reconcile_status(row, await self._clock())
        if status in _WAITING:
            binding = self._binding(row)
            assert binding is not None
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
        """更新审批状态。批准与领域业务执行分属不同请求。"""
        if decision not in {"APPROVE", "REJECT"} or validate_schema("Sha256", payload_hash):
            raise Problem(400, "INVALID_ARGUMENTS", "Invalid operation decision")
        await lock_installation(self.session)
        _, row = await self._load(actor, workspace_id, operation_id, update=True)
        if not compare_digest(row.payload_hash, payload_hash):
            raise Problem(409, "OPERATION_STALE", "Operation summary has changed")
        clock = await self._clock()
        status = _status(row, clock)
        if status not in _WAITING:
            row.status = status
            return _view(row, status)
        binding = self._binding(row)
        if binding is None:
            row.status = "STALE"
            return _view(row, row.status)
        await binding.operation.authorize(self.session, actor, row.payload["args"])
        if status == "APPROVED":
            if decision != "APPROVE":
                raise Problem(409, "OPERATION_ALREADY_DECIDED", "Operation was already approved")
            return _view(row, status)
        row.status = "APPROVED" if decision == "APPROVE" else "REJECTED"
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
        """把领域变更、审核回执和应用状态一起提交，错误由调用方回滚整笔事务。"""
        await lock_installation(self.session)
        _, row = await self._load(
            call.user, workspace_id, operation_id, grant_key=_grant_key(call), update=True
        )
        clock = await self._clock()
        status = _status(row, clock)
        if status not in _WAITING:
            row.status = status
            return _view(row, status)
        binding = self._binding(row)
        if binding is None:
            row.status = "STALE"
            return _view(row, row.status)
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
