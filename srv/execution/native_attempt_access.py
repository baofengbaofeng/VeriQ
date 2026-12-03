"""Connect the device principal confirmed by proof to current attempt authorization.

Current device binding, workspace scope, and initiator policy are reused.
"""

from rest_framework.request import Request

from srv.devices.native_access import require_native_device
from srv.execution.attempt_proof import CredentialProofTransport
from srv.execution.services.attempt_access_orm import AttemptAuthority, verify_attempt
from srv.transport.native_control import native_state


def native_attempt_header_proof(request: Request) -> CredentialProofTransport:
    """Read the token, lease, and fence from public device authorization headers.

    Hand them to the shared parser for format validation, reusing existing proof error codes.
    """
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
    """Register the authenticated device and bound workspace.

    Verify the original attempt, lease, fence, and optional initiator eligibility in the same
    database transaction.
    """
    binding, _ = require_native_device(request, proof.authorization)
    return verify_attempt(
        native_state(request).alias, binding, attempt_id, proof, active=active, requester=requester
    )
