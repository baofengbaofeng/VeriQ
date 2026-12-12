"""Bounded public sort terms. Only server-owned names can reach a query expression."""

import re

from srv.core.problem import Problem

CREATED = {"createdAt": "created_at"}
USERS = {**CREATED, "disabled": "disabled", "systemAdmin": "system_admin"}
FIELDS = {
    "users": USERS,
    "workspaceUsers": {**USERS, "role": "member_role", "membership": "member_status"},
    "sessions": {**CREATED, "lastActiveAt": "last_active_at", "expiresAt": "expires_at"},
    "members": {**CREATED, "status": "status", "role": "role"},
    "invitations": {**CREATED, "expiresAt": "expires_at", "role": "role"},
    "serviceAccounts": {**CREATED, "disabled": "disabled"},
    "serviceTokens": {**CREATED, "expiresAt": "expires_at", "purpose": "purpose"},
    "runtimes": {
        "createdAt": "runtime__created_at",
        "trust": "runtime__trust_status",
        "lastSeenAt": "runtime__last_seen_at",
        "sharing": "shared_with_workspace",
    },
    "plans": {**CREATED, "revision": "revision", "archived": "archived", "policy": "policy_text"},
    "requirements": {**CREATED, "revision": "revision", "parseStatus": "parse_status"},
    "links": {**CREATED, "version": "case_version__version_no"},
    "manual": {**CREATED, "state": "state"},
    "defects": {**CREATED, "state": "state"},
    "connections": {**CREATED, "enabled": "enabled", "kind": "kind"},
    "logs": {**CREATED, "eventAt": "event_at", "level": "level"},
    "credentials": {**CREATED, "revoked": "revoked"},
    "adapters": {**CREATED, "revoked": "revoked", "kind": "adapter_kind"},
    "resources": {
        **CREATED,
        "status": "status",
        "updatedAt": "draft_time",
        "version": "version_number",
    },
    "dependents": {**CREATED, "status": "status", "kind": "kind"},
    "sources": {"sizeBytes": "sizeBytes"},
    "notifications": {
        **CREATED,
        "time": "event__occurred_at",
        "read": "has_read_at",
        "kind": "event__kind",
    },
    "audit": CREATED,
    "providers": {**CREATED, "enabled": "enabled"},
    "calls": {
        **CREATED,
        "status": "status",
        "purpose": "purpose",
        "cost": "cost_micros",
        "inputTokens": "input_tokens",
        "outputTokens": "output_tokens",
    },
    "runs": {**CREATED, "state": "state", "source": "source", "outcome": "outcome_value"},
    "cases": {**CREATED, "state": "state", "outcome": "outcome_value"},
    "artifacts": {**CREATED, "sizeBytes": "size_bytes", "kind": "kind_value"},
    "runArtifacts": {
        **CREATED,
        "sizeBytes": "size_bytes",
        "kind": "kind_value",
        "attempt": "attempt_number",
    },
    "temporary": {
        "position": "position",
        "order": "sibling_order",
        "exact": "exact_match",
        "type": "locator_type",
    },
    "matrix": {"entry": "entry"},
    "preview": {"status": "status"},
}

# Table preferences are independent even when two screens share an HTTP collection.
PREFERENCE_FIELDS = {
    **{key: fields for key, fields in FIELDS.items() if key not in {"temporary", "connections"}},
    **{
        f"resources.{kind}": FIELDS["resources"]
        for kind in (
            "ELEMENT_CATALOG",
            "DATASET",
            "FIXTURE",
            "ASSERTION",
            "ENVIRONMENT",
            "FLOW",
            "CASE",
            "SUITE",
        )
    },
    **{f"connections.{group}": FIELDS["connections"] for group in ("logs", "git", "database")},
    "httpQuery": {"position": "position"},
    "httpForm": {"position": "position"},
    "deviceMembers": CREATED,
    "deploymentAccounts": FIELDS["serviceAccounts"],
    "linkedPlans": FIELDS["plans"],
    "workspaceAudit": CREATED,
    "planDevices": {"trust": "trust"},
    "databaseEvidence": {**CREATED, "outcome": "outcome"},
    "events": {key: key for key in ("sequence", "time", "status", "duration", "severity", "type")},
    "localHistory": {**CREATED, "state": "state", "uploadState": "uploadState"},
    "localAudit": {**CREATED, "outcome": "outcome", "delivered": "delivered"},
    "catalogElements": {key: FIELDS["temporary"][key] for key in ("position", "exact", "type")},
    "datasetRows": {"position": "position", "order": "sibling_order"},
    "importRows": {"position": "position", "order": "sibling_order"},
    **{
        key: {"position": "position"}
        for key in (
            "messageRows",
            "httpRows",
            "httpHeaders",
            "httpParameters",
            "captureRows",
        )
    },
}


def parse_sort(value: str | None, fields: dict[str, str]) -> tuple[str, ...]:
    """Reject repeated keys, invalid directions, unknown identifiers and oversized requests."""
    if value is None:
        return ()
    if not value or len(value) > 2048 or value.count(",") >= 10:
        raise Problem(400, "INVALID_SORT", "Invalid sort")
    result = []
    seen = set()
    for term in value.split(","):
        key, _, direction = term.partition(":")
        column = fields.get(key)
        if "order" in fields and re.fullmatch(r"value[.][A-Za-z_][A-Za-z0-9_.-]{0,159}", key):
            column = key
        if key in seen or column is None or direction not in {"asc", "desc"}:
            raise Problem(400, "INVALID_SORT", "Invalid sort")
        seen.add(key)
        result.append(("-" if direction == "desc" else "") + column)
    return tuple(result)
