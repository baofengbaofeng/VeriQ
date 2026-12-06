"""Service accounts and tokens are created, issued, and revoked under Workspace management permission.

Maintenance endpoints and service enroll consume Bearer tokens. consume accepts only an unrevoked
hash-matching token; require_maintenance additionally checks that the account is not disabled and
has maintenance eligibility. DTO and list responses never return token plaintext; the issue endpoint
echoes it only once at that time.
"""

from srv.core.problem import Problem

SERVICE_TOKEN_PURPOSES = frozenset({"RUNTIME_ENROLLMENT", "MAINTENANCE", "EXECUTION"})


def require_form_token_purpose(origin: str | None, purpose: str) -> None:
    """Plan form issue and revoke manage only execution tokens.

    Independent service account operations may target their own enrollment, maintenance, or
    execution purposes.
    """
    if origin is not None and purpose != "EXECUTION":
        raise Problem(
            422, "PLAN_TOKEN_PURPOSE_REQUIRED", "The plan token form only manages execution tokens"
        )


def validate_service_token_scope(
    purpose: str, operations: list[str] | None, plan_ids: list[str] | None
) -> None:
    """Validate operations and plan scopes for the purpose, including duplicates.

    For declared plans, the caller checks workspace ownership in the current write transaction.
    """
    maintenance = {
        "expired-leases/reap",
        "fixture-cleanups/reconcile",
        "capacity/reconcile",
        "artifacts/expire",
        "lifecycle/expire",
    }
    invalid_purpose = purpose not in SERVICE_TOKEN_PURPOSES
    duplicate_operations = operations is not None and len(operations) != len(set(operations))
    enrollment_operations = purpose == "RUNTIME_ENROLLMENT" and operations
    non_execution_plans = purpose != "EXECUTION" and plan_ids
    invalid_maintenance = purpose == "MAINTENANCE" and (
        not operations or not set(operations) <= maintenance
    )
    invalid_execution = purpose == "EXECUTION" and (
        not operations
        or not set(operations) <= {"trigger", "read", "cancel"}
        or not plan_ids
        or len(plan_ids) > 50
        or len(plan_ids) != len(set(plan_ids))
    )
    if any(
        (
            invalid_purpose,
            duplicate_operations,
            enrollment_operations,
            non_execution_plans,
            invalid_maintenance,
            invalid_execution,
        )
    ):
        raise Problem(
            400, "INVALID_SERVICE_SCOPE", "Explicit bounded maintenance operations required"
        )
