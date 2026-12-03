"""将证明确认的设备主体与当前尝试授权连接起来，复用现行设备绑定、工作区范围和发起人策略。"""

from rest_framework.request import Request

from srv.devices.native_access import require_native_device
from srv.execution.attempt_proof import CredentialProofTransport
from srv.execution.services.attempt_access_orm import AttemptAuthority, verify_attempt
from srv.transport.native_control import native_state


def native_attempt_header_proof(request: Request) -> CredentialProofTransport:
    """从公开设备授权头读取令牌、租约及围栏，交给共用解析器校验格式并沿用既有证明错误码。"""
    return CredentialProofTransport.parse(
        request.headers.get("Authorization", ""),
        request.headers.get("X-VeriQ-Lease-Token", ""),
        request.headers.get("X-VeriQ-Fencing-Token", ""),
    )


def require_native_attempt(
    request: Request,
    attempt_id: str,
    proof: CredentialProofTransport,
    *,
    active: bool = True,
    requester: bool = True,
) -> AttemptAuthority:
    """登记已认证设备及绑定工作区，在同一数据库事务验证原尝试、租约、围栏与可选发起人资格。"""
    binding, _ = require_native_device(request, proof.authorization)
    return verify_attempt(
        native_state(request).alias, binding, attempt_id, proof, active=active, requester=requester
    )
