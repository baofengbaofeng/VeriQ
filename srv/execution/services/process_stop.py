"""Centrally validate the stop-scope declaration of an authenticated, fence-checked Runtime.

Historical non-Mac clients missing fields remain compatible, while platform-mismatched positive
receipts are blocked from releasing online capacity on completion or reconciliation paths.

Input capability comes from the device-authenticated Runtime record, not the control-service host's
system information. The caller first validates Workspace, lease, and fence; this function does not
change those existing authorization conditions. Unknown enums and explicit nulls are rejected by the
formal Schema; this function specifically decides cross-field semantics of positive receipts.
"""

from typing import Any

from srv.core.problem import Problem


def validate_process_stop_claim(
    capabilities: dict[str, Any], process_stopped: bool, scope: str | None
) -> None:
    """Check positive receipt scope against the bound Runtime's registered system capability.

    Failed receipts always preserve unknown state and the isolation entry; this validates declaration
    semantics only and does not upgrade a client-reported capability or scope into a server-verified
    operating-system proof. Darwin may explicitly declare only the controlled Worker/Chrome set or
    that no execution process was actually spawned. Linux and Windows keep the full-descendant
    guarantee and remain compatible with old clients that omit the scope field entirely. An old
    Runtime lacking a system record accepts only a missing scope and does not infer a historical
    platform from new fields. Stop-unknown must remain reportable, so false is not subject to the
    positive receipt's platform scope. Local generation proven not to have spawned a process belongs
    to Runtime; this service does not infer it from PID or business result.
    """
    # false means the controlled set is not yet confirmed stopped; allowing an omitted scope ensures
    # old clients can still proactively report failure and isolate capacity. An explicit scope is
    # saved only as an unconfirmed declaration.
    if not process_stopped:
        return
    os_name = capabilities.get("os")
    # Not-spawned is a cross-platform contract value but still requires a registered platform to
    # accept an explicit guarantee; an old Runtime lacking an OS accepts only a missing scope, so the
    # field cannot imply Mac capability.
    if os_name == "darwin":
        allowed = scope in {"CONTROLLED_WORKER_BROWSER", "NO_PROCESS_SPAWNED"}
    elif os_name in {"linux", "win32"}:
        allowed = scope in {None, "FULL_DESCENDANT_TREE", "NO_PROCESS_SPAWNED"}
    else:
        allowed = scope is None
    # Authorization and fence are checked first by both call entry points; a stable conflict code
    # lets the client preserve capacity and stop-unknown state, without interpreting a scope
    # rejection as new business success or manual audit clearance.
    if not allowed:
        raise Problem(
            409, "PROCESS_STOP_SCOPE_INVALID", "Process stop scope differs from Runtime capability"
        )
