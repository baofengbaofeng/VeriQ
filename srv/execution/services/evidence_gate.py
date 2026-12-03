"""The formal execution gate combines Attempt results and activation provenance.

It also checks whether the current Runtime trust/binding/requester is still valid. This module comment
describes its dedicated invariants and failure semantics. activation_provenance fixes formalEligible;
a post-hoc revocation of credential delivery appends a failure reason.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, NamedTuple



if TYPE_CHECKING:
    from srv.execution.models import AttemptRow


def gate(
    outcome: str | None, provenance: dict[str, Any] | None, *, current: bool = True
) -> dict[str, Any]:
    """Summarize the result, execution provenance, and current eligibility, listing gate failure reasons."""
    reasons = []
    if outcome != "PASSED":
        reasons.append("OUTCOME_NOT_PASSED")
    if not provenance:
        reasons.append("EXECUTION_PROVENANCE_UNKNOWN")
    elif not provenance.get("formalEligible"):
        reasons.append("EXECUTION_NOT_FORMAL")
    if not current:
        reasons.append("CURRENT_RUNTIME_AUTHORITY_REVOKED")
    return {"passed": not reasons, "reasons": reasons}




class RuntimeAuthority(NamedTuple):
    """Record this dispatch's eligibility and credential delivery permission separately.

    Each attempt can interpret the same device binding under its own frozen credential requirements.
    """

    current: bool
    allow_delivery: bool


type ReportAuthorities = dict[tuple[str, str], RuntimeAuthority]




def current_gate(attempt: AttemptRow, authority: RuntimeAuthority) -> dict[str, Any]:
    """Use the authoritative eligibility and binding delivery permission read this time.

    Compute the current gate per each Attempt's own frozen provenance.
    """
    result = gate(attempt.outcome, attempt.execution_provenance, current=authority.current)
    provenance = attempt.execution_provenance or {}
    # required means the snapshot pinned a key reference and does not invent that the runtime
    # actually used those keys. Old snapshots lacking this distinction conservatively reuse the
    # credentialDeliveryAllowed captured at the time as required.
    required = provenance.get(
        "credentialDeliveryRequired", provenance.get("credentialDeliveryAllowed", False)
    )
    if required and provenance.get("credentialDeliveryAllowed") and not authority.allow_delivery:
        result["passed"] = False
        result["reasons"].append("CREDENTIAL_DELIVERY_APPROVAL_REVOKED")
    return result
