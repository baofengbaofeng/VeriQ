"""Assign and record manual testing using immutable instructions and explicit completion."""

from dataclasses import dataclass
from datetime import date, datetime, time
from hashlib import sha256
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from django.db.models import F, Func, IntegerField, Q, QuerySet, Window
from django.db.models.functions import Lower, RowNumber

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.quality.models import ManualExecutionRow, ManualStepResultRow
from srv.resources.models import RequirementDocumentRow, ResourceVersionRow
from srv.resources.services.requirement_documents import parsed_documents
from srv.resources.services.resource_queries import workspace_version_options
from srv.transport.pagination import (
    Page,
    QueryArguments,
    date_filter,
    enums,
    identifier_filter,
    identifiers_filter,
)
from srv.workspaces.services.access_orm import authorize_workspace_member


def filter_creation_dates[Row](
    rows: QuerySet[Any, Row], start: date | None, end: date | None
) -> QuerySet[Any, Row]:
    """Apply inclusive UTC date boundaries before counting manual executions or defects."""
    if start is not None:
        rows = rows.filter(created_at__gte=datetime.combine(start, time.min))
    if end is not None:
        rows = rows.filter(created_at__lte=datetime.combine(end, time.max))
    return rows


FAILURES = frozenset({"FAILED", "BLOCKED"})
TERMINAL = FAILURES | {"PASSED"}
MANUAL_STATES = TERMINAL | {"PENDING", "IN_PROGRESS"}


@dataclass(frozen=True)
class ManualExecutionFilters:
    """Restrict manual executions by current state, assignee and UTC creation date."""

    assignees: tuple[str, ...] = ()
    states: tuple[str, ...] = ()
    start: date | None = None
    end: date | None = None

    @classmethod
    def read(cls, args: QueryArguments) -> "ManualExecutionFilters":
        """Validate optional query conditions before applying them to the workspace."""
        start, end = date_filter(args, "from"), date_filter(args, "to")
        if start is not None and end is not None and start > end:
            raise Problem(400, "INVALID_FILTER", "The manual test date range must be increasing")
        assignees = identifiers_filter(args, "assigneeIds")
        legacy_assignee = identifier_filter(args, "assigneeId")
        states = enums(args, "states", set(MANUAL_STATES), multiple=True)
        legacy_state = enums(args, "state", set(MANUAL_STATES))
        if (assignees and legacy_assignee) or (states and legacy_state):
            raise Problem(400, "INVALID_FILTER", "Choose one query parameter for each filter")
        return cls(
            tuple(
                identifier.lower()
                for identifier in assignees or ((legacy_assignee,) if legacy_assignee else ())
            ),
            tuple(dict.fromkeys(states or legacy_state)),
            start,
            end,
        )


def manual_execution(alias: str, workspace: str, execution_id: str) -> ManualExecutionRow:
    """Locate a manual execution by its scoped public identifier."""
    row = (
        ManualExecutionRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=execution_id.lower(), deleted=False)
        .first()
    )
    if row is None:
        raise Problem(404, "MANUAL_EXECUTION_NOT_FOUND", "Manual test execution not found")
    return row


def _summary(row: ManualExecutionRow) -> dict[str, Any]:
    dto = {
        "id": row.business_id,
        "title": row.title,
        "assigneeId": row.assignee_id,
        "state": row.state,
        "revision": row.revision,
        "createdAt": stamp(row.created_at),
    }
    for name, value in (
        ("caseVersionId", row.case_version_id),
        ("documentId", row.document_id),
        ("retestOfId", row.retest_of_id),
    ):
        if value:
            dto[name] = value
    return dto


def manual_detail(alias: str, row: ManualExecutionRow) -> dict[str, Any]:
    """Join recorded results to the frozen instructions using their original sequence."""
    values = ManualStepResultRow.objects.using(alias).filter(
        workspace_id=row.workspace_id, execution_id=row.business_id, deleted=False
    )
    results = {
        item.step_number: {"outcome": item.outcome, "observation": item.observation}
        for item in values
    }
    return {
        **_summary(row),
        "steps": [
            {"number": number, **step, **results.get(number, {})}
            for number, step in enumerate(row.steps_json, 1)
        ],
    }


def list_manual_executions(
    alias: str,
    workspace: str,
    page: Page,
    filters: ManualExecutionFilters = ManualExecutionFilters(),
) -> dict[str, Any]:
    """Page within the workspace and apply the search before counting."""
    rows = ManualExecutionRow.objects.using(alias).filter(workspace_id=workspace, deleted=False)
    if page.q:
        rows = rows.alias(search=Lower("title")).filter(search__contains=page.q.lower())
    if filters.assignees:
        rows = rows.filter(assignee_id__in=filters.assignees)
    if filters.states:
        rows = rows.filter(state__in=filters.states)
    rows = filter_creation_dates(rows, filters.start, filters.end)
    total = rows.count()
    start = (page.page - 1) * page.size
    if start >= total:
        return page.result([], total)
    current = list(
        rows.defer("steps_json")
        .annotate(
            step_count=Func("steps_json", function="JSON_LENGTH", output_field=IntegerField())
        )
        .order_by(*page.ordering())[start : start + page.size]
    )
    names = dict(
        EmployeeRow.objects.using(alias)
        .filter(business_id__in={row.assignee_id for row in current})
        .values_list("business_id", "display_name")
    )
    documents = {
        identifier: f"{key} v{revision} {source}"
        for identifier, key, revision, source in RequirementDocumentRow.objects.using(alias)
        .filter(
            workspace_id=workspace,
            deleted=False,
            business_id__in={row.document_id for row in current if row.document_id},
        )
        .values_list("business_id", "key", "revision", "source_name")
    }
    versions = {
        identifier: f"{name} v{number}"
        for identifier, name, number in workspace_version_options(alias, workspace)
        .filter(
            kind="CASE",
            business_id__in={row.case_version_id for row in current if row.case_version_id},
        )
        .values_list("business_id", "resource__name", "version_no")
    }
    items = []
    for row in current:
        item = _summary(row)
        # JSON_LENGTH is a query annotation, not a persisted field of ManualExecutionRow.
        item["stepCount"] = vars(row)["step_count"]
        if name := names.get(row.assignee_id):
            item["assigneeName"] = name
        if row.document_id in documents:
            item["documentLabel"] = documents[row.document_id]
        if row.case_version_id in versions:
            item["caseVersionLabel"] = versions[row.case_version_id]
        items.append(item)
    return page.result(items, total)


def latest_manual_case_evidence(
    alias: str, workspace: str, document: str, versions: list[str]
) -> dict[str, dict[str, str]]:
    """Project completed manual results applicable to the document and exact case versions."""
    rows = (
        ManualExecutionRow.objects.using(alias)
        .filter(
            workspace_id=workspace, case_version_id__in=versions, state__in=TERMINAL, deleted=False
        )
        .filter(Q(document_id=document) | Q(document_id__isnull=True))
        .annotate(
            position=Window(
                RowNumber(),
                partition_by=F("case_version_id"),
                order_by=(F("completed_at").desc(), F("id").desc()),
            )
        )
        .filter(position=1)
        .values_list("case_version_id", "business_id", "state")
    )
    return {
        version: {"id": execution, "outcome": state}
        for version, execution, state in rows
        if version
    }


def _verify_sources(alias: str, workspace: str, version: str | None, document: str | None) -> None:
    if (
        version
        and not ResourceVersionRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=version, kind="CASE")
        .exists()
    ):
        raise Problem(404, "CASE_VERSION_NOT_FOUND", "Published case version not found")
    if document and not parsed_documents(alias, workspace).filter(business_id=document).exists():
        raise Problem(404, "REQUIREMENT_DOCUMENT_NOT_FOUND", "Requirement document not found")


def _manual_instructions(
    alias: str, workspace: str, data: dict[str, Any]
) -> tuple[str, list[dict[str, str]], str | None, str | None, str | None]:
    previous_id = data.get("retestOfId", "").lower() or None
    version = data.get("caseVersionId", "").lower() or None
    document = data.get("documentId", "").lower() or None
    steps = data["steps"]
    title = data["title"].strip()
    if not title or any(
        not step["instruction"].strip() or not step["expected"].strip() for step in steps
    ):
        raise Problem(
            422, "MANUAL_STEPS_INVALID", "Each step requires an instruction and expected result"
        )
    if previous_id:
        previous = manual_execution(alias, workspace, previous_id)
        if previous.state not in FAILURES:
            raise Problem(
                409, "MANUAL_RETEST_INVALID", "A retest requires a failed or blocked execution"
            )
        if (
            steps != previous.steps_json
            or (version and version != previous.case_version_id)
            or (document and document != previous.document_id)
        ):
            raise Problem(
                422,
                "MANUAL_RETEST_INVALID",
                "A retest must keep the original instructions and sources",
            )
        version, document = previous.case_version_id, previous.document_id
    return title, steps, previous_id, version, document


def assign_manual_execution(
    alias: str, workspace: str, employee: str, data: dict[str, Any]
) -> dict[str, Any]:
    """Validate the assignee and freeze instructions in an idempotent audited creation."""
    assignee = data.get("assigneeId", employee).lower()
    identifier = str(
        uuid5(NAMESPACE_URL, f"veriq:manual:{workspace}:{employee}:{data['requestId'].lower()}")
    )
    title, steps, previous_id, version, document = _manual_instructions(alias, workspace, data)
    digest = sha256(
        canonical_bytes([assignee, title, steps, previous_id, version, document])
    ).hexdigest()
    existing = (
        ManualExecutionRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=identifier, deleted=False)
        .first()
    )
    if existing:
        if existing.request_hash != digest:
            raise Problem(
                409, "IDEMPOTENCY_CONFLICT", "This request ID already represents different intent"
            )
        return manual_detail(alias, existing)
    authorize_workspace_member(alias, assignee, workspace, Permission.EXECUTE, write=True)
    _verify_sources(alias, workspace, version, document)
    row = ManualExecutionRow.objects.using(alias).create(
        business_id=identifier,
        workspace_id=workspace,
        assignee_id=assignee,
        title=title,
        case_version_id=version,
        document_id=document,
        retest_of_id=previous_id,
        steps_json=steps,
        state="PENDING",
        revision=1,
        request_hash=digest,
        created_at=database_utc(alias),
        created_by="USER:" + employee,
        updated_by="USER:" + employee,
    )
    record_domain_audit(
        alias,
        "USER:" + employee,
        "manual_test.assigned",
        identifier,
        actor_id=employee,
        workspace_id=workspace,
    )
    return manual_detail(alias, row)


def _recordable(row: ManualExecutionRow, employee: str, revision: int) -> None:
    if row.assignee_id != employee:
        raise Problem(
            403, "MANUAL_ASSIGNMENT_REQUIRED", "The assigned tester must record this execution"
        )
    if row.revision != revision:
        raise Problem(
            409, "MANUAL_REVISION_CONFLICT", "Read the latest manual execution before updating it"
        )
    if row.state in TERMINAL:
        raise Problem(409, "MANUAL_EXECUTION_FINISHED", "The manual execution is already complete")


def record_manual_step(
    alias: str,
    row: ManualExecutionRow,
    employee: str,
    number: int,
    data: dict[str, Any],
) -> dict[str, Any]:
    """Record a single step under the same write lock and audit its operation ID."""
    _recordable(row, employee, data["revision"])
    if not 1 <= number <= len(row.steps_json):
        raise Problem(404, "MANUAL_STEP_NOT_FOUND", "Manual test step not found")
    outcome, observation = data["outcome"], data["observation"]
    if outcome in FAILURES and not observation.strip():
        raise Problem(
            422, "MANUAL_OBSERVATION_REQUIRED", "Failed or blocked steps require an observation"
        )
    actor = "USER:" + employee
    values = ManualStepResultRow.objects.using(alias)
    values.update_or_create(
        workspace_id=row.workspace_id,
        execution_id=row.business_id,
        step_number=number,
        create_defaults={
            "outcome": outcome,
            "observation": observation,
            "created_by": actor,
            "updated_by": actor,
        },
        defaults={"outcome": outcome, "observation": observation, "updated_by": actor},
    )
    row.state, row.revision, row.updated_by = "IN_PROGRESS", row.revision + 1, actor
    row.save(using=alias, update_fields=["state", "revision", "updated_by"])
    record_domain_audit(
        alias,
        actor,
        "manual_test.step_recorded",
        row.business_id,
        actor_id=employee,
        workspace_id=row.workspace_id,
    )
    return manual_detail(alias, row)


def complete_manual_execution(
    alias: str, row: ManualExecutionRow, employee: str, revision: int
) -> dict[str, Any]:
    """Close the run with the outcome derived from the recorded manual steps."""
    _recordable(row, employee, revision)
    outcomes = list(
        ManualStepResultRow.objects.using(alias)
        .filter(workspace_id=row.workspace_id, execution_id=row.business_id, deleted=False)
        .values_list("outcome", flat=True)
    )
    if len(outcomes) != len(row.steps_json) and "BLOCKED" not in outcomes:
        raise Problem(
            422,
            "MANUAL_STEPS_INCOMPLETE",
            "Record all steps or identify a blocking step before completion",
        )
    state = next(outcome for outcome in ("FAILED", "BLOCKED", "PASSED") if outcome in outcomes)
    actor = "USER:" + employee
    row.state, row.revision, row.updated_by = state, row.revision + 1, actor
    row.completed_at = database_utc(alias)
    row.save(using=alias, update_fields=["state", "revision", "updated_by", "completed_at"])
    record_domain_audit(
        alias,
        actor,
        "manual_test.completed",
        row.business_id,
        actor_id=employee,
        workspace_id=row.workspace_id,
    )
    return manual_detail(alias, row)
