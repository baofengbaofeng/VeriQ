"""Track an observed failure and its verified retest in the authorized workspace."""

from dataclasses import dataclass
from datetime import date
from hashlib import sha256
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from django.db.models import F, OuterRef, Q, QuerySet, Subquery
from django.db.models.functions import Lower

from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.models import CaseExecutionRow
from srv.execution.services.run_queries_orm import get_workspace_case_execution
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.quality.defect_attachments import (
    DefectAttachment,
    attachment_metadata,
    read_attachments,
    save_attachments,
)
from srv.quality.manual_executions import FAILURES, filter_creation_dates, manual_execution
from srv.quality.models import ManualExecutionRow, TestDefectRow
from srv.resources.models import ResourceVersionRow
from srv.transport.pagination import Page, QueryArguments, date_filter, enums

_TRANSITIONS = {
    "OPEN": {"IN_PROGRESS", "READY_FOR_RETEST"},
    "IN_PROGRESS": {"OPEN", "READY_FOR_RETEST"},
    "READY_FOR_RETEST": {"IN_PROGRESS", "CLOSED"},
    "CLOSED": {"OPEN"},
}
_SOURCES = {"MANUAL": "manual_execution_id", "AUTOMATED": "case_execution_id"}
DEFECT_EXECUTION_SOURCES = frozenset(_SOURCES)
_AUTOMATED_FAILURES = ("FAILED", "ERROR")


@dataclass(frozen=True)
class DefectFilters:
    """Restrict the defect list by source, state, and UTC creation days."""

    states: tuple[str, ...] = ()
    sources: tuple[str, ...] = ()
    start: date | None = None
    end: date | None = None

    @classmethod
    def read(cls, args: QueryArguments) -> "DefectFilters":
        """Parse the filters applied before paging workspace defects."""
        start, end = date_filter(args, "from"), date_filter(args, "to")
        if start is not None and end is not None and start > end:
            raise Problem(400, "INVALID_FILTER", "The defect date range must be increasing")
        return cls(
            states=tuple(enums(args, "state", set(_TRANSITIONS), multiple=True)),
            sources=tuple(enums(args, "source", set(_SOURCES), multiple=True)),
            start=start,
            end=end,
        )


def defect(alias: str, workspace: str, defect_id: str) -> TestDefectRow:
    """Locate a defect in the verified workspace."""
    row = (
        TestDefectRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=defect_id.lower(), deleted=False)
        .first()
    )
    if row is None:
        raise Problem(404, "TEST_DEFECT_NOT_FOUND", "Test defect not found")
    return row


def _summary(row: TestDefectRow) -> dict[str, Any]:
    data = {
        "id": row.business_id,
        "title": row.title,
        "description": row.description,
        "issueKey": row.issue_key,
        "state": row.state,
        "revision": row.revision,
        "createdAt": stamp(row.created_at),
    }
    for name, value in (
        ("manualExecutionId", row.manual_execution_id),
        ("caseExecutionId", row.case_execution_id),
        ("retestExecutionId", row.retest_execution_id),
        ("retestCaseExecutionId", row.retest_case_execution_id),
    ):
        if value:
            data[name] = value
    return data


def defect_detail(alias: str, row: TestDefectRow) -> dict[str, Any]:
    """Project the verified execution evidence pointer for a defect detail read."""
    data = _summary(row)
    if row.case_execution_id:
        source = get_workspace_case_execution(alias, row.workspace_id, row.case_execution_id)
        data["runId"] = source.run_id
    if attachments := attachment_metadata(alias, row):
        data["attachments"] = attachments
    return data


def list_defects(
    alias: str, workspace: str, page: Page, filters: DefectFilters = DefectFilters()
) -> dict[str, Any]:
    """Read the requested filtered page in the current authorized workspace snapshot."""
    rows = TestDefectRow.objects.using(alias).filter(workspace_id=workspace, deleted=False)
    if page.q:
        needle = page.q.lower()
        rows = rows.alias(search_title=Lower("title"), search_issue=Lower("issue_key")).filter(
            Q(search_title__contains=needle) | Q(search_issue__contains=needle)
        )
    if filters.states:
        rows = rows.filter(state__in=filters.states)
    if filters.sources:
        source = Q()
        for kind in filters.sources:
            source |= Q(**{f"{_SOURCES[kind]}__isnull": False})
        rows = rows.filter(source)
    rows = filter_creation_dates(rows, filters.start, filters.end)
    total = rows.count()
    start = (page.page - 1) * page.size
    current = rows.order_by(*page.ordering())[start : start + page.size] if start < total else []
    return page.result([_summary(row) for row in current], total)


def _bad_source() -> Problem:
    return Problem(
        422, "TEST_DEFECT_SOURCE_INVALID", "Select a failed test execution from this workspace"
    )


@dataclass(frozen=True)
class ExecutionOptionFilters:
    """Identify the original execution type or the defect awaiting a retest."""

    source: str | None
    defect_id: str | None
    execution_id: str | None


def _execution_options(
    alias: str, workspace: str, filters: ExecutionOptionFilters
) -> QuerySet[Any, tuple[str, str | None, str]]:
    previous = defect(alias, workspace, filters.defect_id) if filters.defect_id else None
    manual = bool(previous.manual_execution_id) if previous else filters.source == "MANUAL"
    options: QuerySet[ManualExecutionRow | CaseExecutionRow, tuple[str, str | None, str]]
    if manual:
        manual_rows = ManualExecutionRow.objects.using(alias).filter(
            workspace_id=workspace, deleted=False
        )
        if previous:
            manual_rows = manual_rows.filter(
                retest_of_id=previous.manual_execution_id, state="PASSED"
            )
        else:
            manual_rows = manual_rows.filter(state__in=FAILURES)
        options = manual_rows.annotate(
            option_title=F("title"), option_outcome=F("state")
        ).values_list("business_id", "option_title", "option_outcome")
    else:
        cases = CaseExecutionRow.objects.using(alias).filter(
            workspace_id=workspace, has_published_case_version_id=True, has_outcome=True
        )
        if previous:
            if not previous.case_execution_id:
                raise _bad_source()
            original = get_workspace_case_execution(alias, workspace, previous.case_execution_id)
            cases = cases.filter(
                id__gt=original.id,
                published_case_version_id=original.published_case_version_id,
                outcome_value="PASSED",
            )
        else:
            cases = cases.filter(outcome_value__in=_AUTOMATED_FAILURES)
        published_title = (
            ResourceVersionRow.objects.using(alias)
            .filter(
                workspace_id=workspace,
                resource__workspace_id=workspace,
                business_id=OuterRef("published_case_version_id"),
            )
            .values("resource__name")[:1]
        )
        options = cases.annotate(
            option_title=Subquery(published_title), option_outcome=F("outcome_value")
        ).values_list("business_id", "option_title", "option_outcome")
    return options


def list_defect_execution_options(
    alias: str,
    workspace: str,
    page: Page,
    filters: ExecutionOptionFilters,
) -> dict[str, Any]:
    """Page eligible failure sources or the passing retests of a scoped defect."""
    options = _execution_options(alias, workspace, filters)
    if filters.execution_id:
        options = options.filter(business_id=filters.execution_id.lower())
    if page.q:
        term = page.q.lower()
        options = options.alias(folded_title=Lower("option_title")).filter(
            Q(folded_title__contains=term) | Q(business_id__contains=term)
        )
    total = options.count()
    start = (page.page - 1) * page.size
    rows = options.order_by("-id")[start : start + page.size] if start < total else ()
    return page.result(
        [
            {"id": identifier, "title": title, "outcome": outcome}
            for identifier, title, outcome in rows
        ],
        total,
    )


def _check_original_execution(
    alias: str, workspace: str, manual: str | None, automated: str | None
) -> None:
    if manual and not automated:
        if manual_execution(alias, workspace, manual).state not in FAILURES:
            raise _bad_source()
    elif automated and not manual:
        execution = get_workspace_case_execution(alias, workspace, automated)
        if (
            execution.outcome not in _AUTOMATED_FAILURES
            or not execution.has_published_case_version_id
        ):
            raise _bad_source()
    else:
        raise _bad_source()


def _defect_digest(intent: list[Any], files: list[DefectAttachment]) -> str:
    """Preserve the original fingerprint for requests that have no attachment content."""
    if files:
        intent.append([file.fingerprint() for file in files])
    return sha256(canonical_bytes(intent)).hexdigest()


def _defect_details(data: dict[str, Any]) -> tuple[str, str, str]:
    """Normalize the text once for both the idempotency digest and the saved defect."""
    title, description, issue_key = (
        data["title"].strip(),
        data["description"].strip(),
        data.get("issueKey", "").strip(),
    )
    if not title or not description:
        raise Problem(422, "TEST_DEFECT_TEXT_REQUIRED", "Enter a title and description")
    return title, description, issue_key


def create_defect(
    alias: str, workspace: str, employee: str, data: dict[str, Any], settings: Settings
) -> dict[str, Any]:
    """Capture a real failed source without changing the original execution record."""
    manual = data.get("manualExecutionId", "").lower() or None
    automated = data.get("caseExecutionId", "").lower() or None
    details = _defect_details(data)
    identifier = str(
        uuid5(NAMESPACE_URL, f"veriq:defect:{workspace}:{employee}:{data['requestId'].lower()}")
    )
    files = read_attachments(data.get("attachments", []))
    digest = _defect_digest([manual, automated, *details], files)
    rows = TestDefectRow.objects.using(alias)
    existing = rows.filter(workspace_id=workspace, business_id=identifier, deleted=False).first()
    if existing:
        if existing.request_hash != digest:
            raise Problem(
                409, "IDEMPOTENCY_CONFLICT", "This request ID already represents different intent"
            )
        return defect_detail(alias, existing)
    _check_original_execution(alias, workspace, manual, automated)
    actor = "USER:" + employee
    row = rows.create(
        business_id=identifier,
        workspace_id=workspace,
        manual_execution_id=manual,
        case_execution_id=automated,
        title=details[0],
        description=details[1],
        issue_key=details[2],
        state="OPEN",
        revision=1,
        request_hash=digest,
        created_at=database_utc(alias),
        created_by=actor,
        updated_by=actor,
    )
    save_attachments(alias, row, files, actor, settings)
    record_domain_audit(
        alias,
        actor,
        "test_defect.created",
        identifier,
        actor_id=employee,
        workspace_id=workspace,
    )
    return defect_detail(alias, row)


def _check_retest(
    alias: str, row: TestDefectRow, manual: str | None, automated: str | None
) -> None:
    workspace = row.workspace_id
    if row.manual_execution_id and manual and not automated:
        followup = manual_execution(alias, workspace, manual)
        if followup.retest_of_id == row.manual_execution_id and followup.state == "PASSED":
            return
    elif row.case_execution_id and automated and not manual:
        previous = get_workspace_case_execution(alias, workspace, row.case_execution_id)
        retest = get_workspace_case_execution(alias, workspace, automated)
        if (
            retest.id > previous.id
            and retest.outcome == "PASSED"
            and retest.has_published_case_version_id
            and previous.published_case_version_id == retest.published_case_version_id
        ):
            return
    raise Problem(422, "TEST_DEFECT_RETEST_REQUIRED", "Select a matching passing retest")


def update_defect(
    alias: str, row: TestDefectRow, employee: str, data: dict[str, Any]
) -> dict[str, Any]:
    """Advance defect triage and apply a passing retest under the current revision."""
    if row.revision != data["revision"]:
        raise Problem(
            409, "TEST_DEFECT_REVISION_CONFLICT", "Read the latest defect before updating it"
        )
    state = data.get("state", row.state)
    if state != row.state and state not in _TRANSITIONS[row.state]:
        raise Problem(
            409, "TEST_DEFECT_STATE_INVALID", "This defect state transition is unavailable"
        )
    manual = data.get("retestExecutionId", "").lower() or row.retest_execution_id
    automated = data.get("retestCaseExecutionId", "").lower() or row.retest_case_execution_id
    has_new_retest = "retestExecutionId" in data or "retestCaseExecutionId" in data
    if has_new_retest and (state not in ("READY_FOR_RETEST", "CLOSED") or row.state == "CLOSED"):
        raise Problem(
            409, "TEST_DEFECT_STATE_INVALID", "Record a retest while verifying the defect"
        )
    if has_new_retest or (state == "CLOSED" and row.state != state):
        _check_retest(alias, row, manual, automated)
    if row.state == "CLOSED" and state == "OPEN":
        manual, automated = None, None
    issue_key = data.get("issueKey", row.issue_key).strip()
    if (state, issue_key, manual, automated) == (
        row.state,
        row.issue_key,
        row.retest_execution_id,
        row.retest_case_execution_id,
    ):
        return defect_detail(alias, row)
    actor = "USER:" + employee
    row.state, row.issue_key = state, issue_key
    row.retest_execution_id, row.retest_case_execution_id = manual, automated
    row.updated_by, row.revision = actor, row.revision + 1
    row.save(
        using=alias,
        update_fields=[
            "state",
            "issue_key",
            "retest_execution_id",
            "retest_case_execution_id",
            "updated_by",
            "revision",
        ],
    )
    record_domain_audit(
        alias,
        actor,
        "test_defect.updated",
        row.business_id,
        actor_id=employee,
        workspace_id=row.workspace_id,
    )
    return defect_detail(alias, row)
