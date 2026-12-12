"""Read bounded model context from the authorized private session.

Current workspace scope is rechecked against the published catalog, report headers, and receipts.
"""

from datetime import timedelta
from typing import Any

from django.db.models import Case, F, IntegerField, Q, Value, When
from django.db.models.functions import StrIndex
from django.db.models.lookups import GreaterThan

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.agent.models import AgentHistoryTurnRow, AgentSessionRow
from srv.agent.services.agent_context import UUID_IN_TEXT, _visible_selection, safe_plan
from srv.agent.services.agent_domains import DATABASE_RECEIPT
from srv.agent.services.agent_sessions import receipt_dto
from srv.agent.services.agent_turn_queries_orm import authorized_form_receipts
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow
from srv.execution.models import ExecutionPlanRow, RunRow
from srv.execution.services.dispatch_orm import check_runtime_dispatch
from srv.resources.models import ResourceVersionRow
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import workspace_actor


def _rank(text: str, *fields: str) -> Case:
    criteria = Q()
    for field in fields:
        criteria |= Q(GreaterThan(StrIndex(Value(text), F(field)), Value(0)))
    return Case(When(criteria, then=Value(0)), default=Value(1), output_field=IntegerField())


def _pinned(pinned: set[str], field: str) -> Case:
    return Case(When(**{field + "__in": pinned, "then": Value(0)}), default=Value(1))


def _assets(
    alias: str, workspace_id: str, mentions: str, plans: list[ExecutionPlanRow]
) -> list[dict[str, Any]]:
    pinned = {
        p.selection[field] for p in plans for field in ("suiteVersionId", "environmentVersionId")
    }
    result: list[dict[str, Any]] = []
    versions = ResourceVersionRow.objects.using(alias).select_related("resource")
    for kind in ("SUITE", "CASE", "ENVIRONMENT"):
        candidates = (
            versions.filter(
                workspace_id=workspace_id,
                resource__workspace_id=workspace_id,
                kind=kind,
                resource__kind=kind,
            )
            .exclude(resource__status="ARCHIVED")
            .filter(Q(business_id=F("resource__latest_version_id")) | Q(business_id__in=pinned))
            .order_by(
                _rank(mentions, "resource__key", "resource__name", "business_id"),
                _pinned(pinned, "business_id"),
                "-published_at",
                "business_id",
            )[:24]
        )
        for version in candidates:
            doc = version.document_json["document"]
            asset: dict[str, Any] = {
                "versionId": version.business_id,
                "kind": kind,
                "name": version.resource.name,
                "key": version.resource.key,
            }
            if kind == "ENVIRONMENT":
                asset["roleKeys"] = [role["roleKey"] for role in doc["roles"]][:32]
            if kind == "CASE":
                asset.update(title=doc["title"][:160], roleKey=doc["roleKey"])
            if kind == "SUITE":
                suite_cases = [member["versionId"] for member in doc["cases"]]
                asset.update(caseCount=len(suite_cases), caseVersionIds=suite_cases[:32])
                pinned.update(suite_cases[:32])
            result.append(asset)
    visible_cases = {item["versionId"] for item in result if item["kind"] == "CASE"}
    for item in result:
        if item["kind"] == "SUITE":
            item["caseVersionIds"] = [cid for cid in item["caseVersionIds"] if cid in visible_cases]
    return result


def _runtimes(
    alias: str,
    workspace: WorkspaceRow,
    employee_id: str,
    mentions: str,
    plans: list[ExecutionPlanRow],
) -> list[dict[str, Any]]:
    pinned = {rid for plan in plans for rid in plan.selection["runtimeIds"]}
    candidates = (
        RuntimeBindingRow.objects.using(alias)
        .filter(workspace_id=workspace.business_id, active=True)
        .exclude(runtime__trust_status="REVOKED")
        .order_by(
            _rank(mentions, "runtime__name", "runtime_id"),
            _pinned(pinned, "runtime_id"),
            "-runtime__created_at",
        )
        .values_list("runtime_id", flat=True)[:80]
    )
    recent = now() - timedelta(minutes=1)
    result: list[dict[str, Any]] = []
    for runtime_id in candidates:
        try:
            runtime = check_runtime_dispatch(alias, employee_id, workspace, [runtime_id])[0]
        except Problem as problem:
            if problem.status not in {401, 403, 404}:
                raise
            continue
        result.append(
            {
                "id": runtime.business_id,
                "name": runtime.name,
                "location": runtime.location,
                "online": runtime.has_last_seen_at and runtime.last_seen_at > recent,
                "browsers": [
                    browser
                    for browser in runtime.capabilities.get("browsers", [])
                    if browser in ("chromium", "webkit", "firefox")
                ],
            }
        )
        if len(result) == 24:
            break
    return result


def _runs(
    alias: str,
    workspace: WorkspaceRow,
    employee_id: str,
    text: str,
    recent: list[AgentHistoryTurnRow],
) -> list[dict[str, Any]]:
    runs = RunRow.objects.using(alias).filter(workspace_id=workspace.business_id)
    mentioned = [rid.lower() for rid in UUID_IN_TEXT.findall(text)[:8]]
    explicit = runs.filter(business_id__in=mentioned).values_list("business_id", flat=True)
    requested = list(
        dict.fromkeys(
            [
                *explicit,
                *(turn.related_run_id for turn in reversed(recent) if turn.has_related_run_id),
            ]
        )
    )[:4]
    if not requested:
        return []
    Authorization.require(
        workspace_actor(employee_id, workspace),
        WorkspaceScope(workspace.business_id),
        Permission.VIEW,
    )
    selected = {
        row.business_id: {"runId": row.business_id, "state": row.state, "outcome": row.outcome}
        for row in runs.filter(business_id__in=requested)
    }
    return [selected[rid] for rid in requested if rid in selected]


def _context_history(
    alias: str, owner: AgentSessionRow, workspace: WorkspaceRow
) -> tuple[list[AgentHistoryTurnRow], list[dict[str, Any]], list[dict[str, Any] | None]]:
    recent = list(
        AgentHistoryTurnRow.objects.using(alias)
        .filter(session_id=owner.business_id, status="COMPLETED")
        # Fresh verification is scoped to this turn and the current connection revision.
        .filter(Q(receipt__isnull=True) | ~Q(receipt__has_key=DATABASE_RECEIPT))
        .only(
            "business_id",
            "status",
            "text",
            "reply",
            "receipt",
            "proposal",
            "related_run_id",
            "has_related_run_id",
            "workspace_capability",
            "has_workspace_capability",
        )
        .order_by("-created_at", "-business_id")[:8]
    )[::-1]
    receipts = authorized_form_receipts(alias, workspace, owner.user_id, recent, for_model=True)
    history: list[dict[str, Any]] = []
    plan_proposals = []
    for turn in recent:
        item: dict[str, Any] = {"text": turn.text[:1200], "reply": (turn.reply or "")[:1800]}
        public_receipt = receipt_dto(turn.receipt)
        if public_receipt:
            item["receipt"] = public_receipt
        if turn.business_id in receipts:
            item["workspaceFormReceipts"] = receipts[turn.business_id]
        history.append(item)
        proposal = turn.proposal
        plan_proposals.append(
            proposal
            if proposal and proposal.get("type") in {"SAVE_PLAN", "TRIGGER_PLAN", "RUN_ONCE"}
            else None
        )
    return recent, history, plan_proposals


def _visible_plans(
    plans: list[ExecutionPlanRow],
    runtimes: list[dict[str, Any]],
    assets: list[dict[str, Any]],
    history: list[dict[str, Any]],
    plan_proposals: list[dict[str, Any] | None],
) -> tuple[list[ExecutionPlanRow], set[str]]:
    visible = {runtime["id"] for runtime in runtimes}
    versions = {asset["versionId"] for asset in assets}
    plans = [
        plan
        for plan in plans
        if set(plan.selection["runtimeIds"]) <= visible
        and {plan.selection["suiteVersionId"], plan.selection["environmentVersionId"]} <= versions
    ]
    plan_ids = {p.business_id for p in plans}
    for item, proposal in zip(history, plan_proposals, strict=True):
        if not proposal or ("planId" in proposal and proposal["planId"] not in plan_ids):
            continue
        selections = [
            proposal[field] for field in ("plan", "previousPlan", "selection") if field in proposal
        ]
        if all(_visible_selection(selected, visible, versions) for selected in selections):
            item["proposal"] = proposal

    return plans, visible | versions | plan_ids


def _mask_references(history: list[dict[str, Any]], allowed_ids: set[str]) -> None:
    for item in history:
        for field in ("text", "reply"):
            item[field] = UUID_IN_TEXT.sub(
                lambda match: (
                    match[0] if match[0].lower() in allowed_ids else "[unavailable reference]"
                ),
                item[field],
            )


def build_native_context(
    alias: str,
    owner: AgentSessionRow,
    workspace: WorkspaceRow,
    text: str,
    attachments: list[dict[str, str]] | None,
) -> dict[str, Any]:
    """Inside the admission transaction, read bounded history, plans, resources, and report headers.

    Only public facts the model may use are provided.
    """
    recent, history, plan_proposals = _context_history(alias, owner, workspace)
    mentions = (
        text
        + " "
        + " ".join(
            str(proposal or item.get("receipt") or "")
            for proposal, item in zip(plan_proposals, history, strict=True)
        )
    )
    plans = list(
        ExecutionPlanRow.objects.using(alias)
        .filter(workspace_id=owner.workspace_id, archived=False)
        .order_by(
            _rank(text, "business_id", "name"),
            _rank(mentions, "business_id"),
            "-created_at",
            "business_id",
        )[:10]
    )
    assets = _assets(alias, owner.workspace_id, mentions, plans)
    runtimes = _runtimes(alias, workspace, owner.user_id, mentions, plans)
    plans, allowed_ids = _visible_plans(plans, runtimes, assets, history, plan_proposals)
    runs = _runs(alias, workspace, owner.user_id, text, recent)
    allowed_ids.update(run["runId"] for run in runs)
    _mask_references(history, allowed_ids)
    context: dict[str, Any] = {
        "request": text,
        "history": history,
        "assets": assets,
        "runtimes": runtimes,
        "plans": [{"id": plan.business_id, **safe_plan(plan)} for plan in plans],
        "runs": runs,
    }
    if attachments:
        context["attachments"] = attachments
    _bound_context(context, history, assets, runtimes)
    return context


def _bound_context(
    context: dict[str, Any],
    history: list[dict[str, Any]],
    assets: list[dict[str, Any]],
    runtimes: list[dict[str, Any]],
) -> None:
    # Constrain the provider request by actual serialized size, preferring directly named
    # candidates, recent related turns, and objects still currently usable.
    for items in (history, assets, context["plans"], runtimes):
        while items and len(canonical_bytes(context)) > 65536:
            items.pop(0 if items is history else -1)
    if context.get("attachments") and len(canonical_bytes(context)) > 65536:
        raise Problem(422, "AI_REQUEST_LIMIT", "Conversation context exceeds the attachment limit")
