"""Build a diff proposal from the originally approved plan and published versions.

The exact reviewable selection is handed to the employee for explicit confirmation.
"""

from __future__ import annotations

from typing import Any, TYPE_CHECKING

from jsonschema import ValidationError

from srv.agent.services.agent_context import safe_plan
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.execution.services.selection import check_selection, invalid_selection

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow


def compose_plan_proposal(
    value: Any, context: dict[str, Any], row: ExecutionPlanRow | None
) -> dict[str, Any]:
    """Build a public proposal from the persisted plan and the diff baseline sent to the model.

    Unchosen fields are preserved at their real revision at the time.
    """
    if not isinstance(value, dict) or "previousPlan" in value:
        raise invalid_selection()
    proposal = dict(value)
    base = None
    kind = proposal.get("type")
    if "planId" in proposal:
        offered = next((p for p in context["plans"] if p["id"] == proposal["planId"]), None)
        if offered is None or row is None:
            raise invalid_selection()
        if row.archived or row.revision != offered["revision"]:
            raise Problem(409, "PLAN_REVISION_CONFLICT", "Review the current active plan revision")
        base = safe_plan(row)
        # Compare the revision the model chose against the revision actually sent to it before
        # merging; a stale or revision-less delta must not be auto-upgraded.
        if kind == "SAVE_PLAN":
            patch = proposal.get("plan")
            if not isinstance(patch, dict) or patch.get("revision") != base["revision"]:
                raise invalid_selection()
            # When the model returns a full form, redaction placeholders also denote baseline
            # values; the actual merge must keep original configuration never sent to the provider.
            changes = {k: v for k, v in patch.items() if v != offered.get(k)}
            proposal.update(plan={**base, **changes}, previousPlan=base)
        elif proposal.get("planRevision") != base["revision"]:
            raise invalid_selection()
        elif kind == "RUN_ONCE":
            patch = proposal.get("selection")
            if not isinstance(patch, dict):
                raise invalid_selection()
            base_selection = {
                k: v
                for k, v in base.items()
                if k not in {"name", "revision", "overlapPolicy", "maxCaseRetries"}
            }
            if "caseVersionIds" in patch:
                base_selection.pop("suiteVersionId")
            proposal["selection"] = {
                **base_selection,
                "maxRetries": base["maxCaseRetries"],
                **patch,
            }
    try:
        validate_api("AgentProposal", proposal)
        if kind == "RUN_ONCE":
            validate_api("RunCreate", proposal["selection"])
    except ValidationError:
        raise invalid_selection() from None
    selection = proposal.get("plan") or proposal.get("selection") or base
    check_selection(
        selection,
        {a["versionId"]: a for a in context["assets"]},
        {r["id"]: r for r in context["runtimes"]},
    )
    return proposal
