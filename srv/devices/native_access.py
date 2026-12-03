"""将当前设备凭据校验结果附加到原生 HTTP 请求，后续领域处理与操作审计使用已核验的设备和工作区。"""

from rest_framework.request import Request

from srv.devices.models import RuntimeBindingRow, RuntimeTokenRow
from srv.devices.services.token_orm import verify_device_token
from srv.transport.native_control import bind_native_machine, native_state


def require_native_device(
    request: Request, authorization: str
) -> tuple[RuntimeBindingRow, RuntimeTokenRow]:
    """解析当前请求的设备凭据并复核绑定及所有者资格，返回令牌和绑定，并登记已核验的审计主体。"""
    state = native_state(request)
    binding, token = verify_device_token(state.alias, authorization)
    bind_native_machine(state, "RUNTIME", binding.runtime_id, workspace_id=binding.workspace_id)
    return binding, token
