"""Link authenticated native form requests and in-transaction business results to Agent private turns.

The domain layer verifies ownership.
"""

from rest_framework.request import Request

from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER
from srv.agent.services.form_receipt_orm import FormAction, record_form_receipt
from srv.transport.native_control import native_employee, native_state


# The workspace, device, credential and model handlers pass this form-receipt signature.
# pylint: disable-next=too-many-arguments
def record_workspace_form_receipt(
    request: Request,
    workspace_id: str,
    action: str,
    target_id: str,
    *,
    capability: str,
    revision: int | None = None,
) -> None:
    """Extract the form origin from the current request.

    The verified employee, workspace, capability, and actual operation result are passed within the
    business transaction.
    """
    origin = request.headers.get(FORM_ORIGIN_HEADER)
    if origin is not None:
        state = native_state(request)
        record_form_receipt(
            state.alias,
            state.actor,
            native_employee(request).business_id,
            origin,
            FormAction(workspace_id, action, target_id, capability, revision),
        )
