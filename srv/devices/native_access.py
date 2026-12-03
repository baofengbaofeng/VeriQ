"""Attach the current device credential verification result to a native HTTP request; subsequent domain handling.

Operation audit use the verified device and workspace.
"""

from rest_framework.request import Request

from srv.devices.models import RuntimeBindingRow, RuntimeTokenRow
from srv.devices.services.token_orm import verify_device_token
from srv.transport.native_control import bind_native_machine, native_state


def require_native_device(
    request: Request, authorization: str
) -> tuple[RuntimeBindingRow, RuntimeTokenRow]:
    """Parse the request's device credential, re-check binding and owner eligibility, return the token and binding.

    Register the verified audit subject.
    """
    state = native_state(request)
    binding, token = verify_device_token(state.alias, authorization)
    bind_native_machine(state, "RUNTIME", binding.runtime_id, workspace_id=binding.workspace_id)
    return binding, token
