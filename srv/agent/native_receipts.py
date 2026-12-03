"""把通过员工认证的原生表单请求和事务内业务结果关联到 Agent 私有轮次，由领域层校验归属。"""

from rest_framework.request import Request

from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER
from srv.agent.services.form_receipt_orm import record_form_receipt
from srv.transport.native_control import native_employee, native_state


def record_workspace_form_receipt(
    request: Request,
    workspace_id: str,
    action: str,
    target_id: str,
    *,
    capability: str,
    revision: int | None = None,
) -> None:
    """从当前请求提取表单来源，在业务事务内传递已验证员工、工作区、能力和实际操作结果。"""
    origin = request.headers.get(FORM_ORIGIN_HEADER)
    if origin is not None:
        state = native_state(request)
        record_form_receipt(
            state.alias,
            state.actor,
            native_employee(request).business_id,
            origin,
            workspace_id,
            action,
            target_id,
            capability=capability,
            revision=revision,
        )
