"""Import and read immutable test requirements through shared workspace operations."""

from typing import TypedDict, Unpack, Any
from uuid import NAMESPACE_URL, UUID, uuid5

from django.db.models import (
    Case,
    CharField,
    Count,
    Exists,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
    Value,
    When,
)
from django.db.models.functions import Coalesce, Lower

from srv.accounts.models import EmployeeRow
from srv.config.settings import Settings
from srv.persistence.attachment_storage import attachment_fields, schedule_publication
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.resources.models import (
    RequirementAttachmentRow,
    RequirementCaseLinkRow,
    RequirementDocumentRow,
    RequirementParsingRow,
)
from srv.resources.services.requirement_import_sources import OriginalSource
from srv.resources.services.requirement_parsing_sources import stage_requirement_sources
from srv.resources.services.requirement_parsing_store import create_pending, get_parsing
from srv.transport.pagination import Page


def _metadata(row: RequirementDocumentRow) -> dict[str, Any]:
    return {
        "documentId": row.business_id,
        "key": row.key,
        "title": row.title or row.source_name,
        "revision": row.revision,
        "sourceName": row.source_name,
        "sourceFormat": row.source_format,
        "sha256": row.content_hash,
        "createdAt": stamp(row.created_at),
    }


_PUBLIC_STATES = {
    "PENDING": "PENDING",
    "RUNNING": "PENDING",
    "FAILED": "FAILED",
    "SUCCEEDED": "PARSED",
}


def _public_state(state: str | None) -> str:
    return _PUBLIC_STATES.get(state or "SUCCEEDED", "PARSED")


def parsed_documents(alias: str, workspace: str) -> QuerySet[RequirementDocumentRow]:
    """Exclude unfinished and failed revisions before selection, counting and pagination."""
    unavailable = (
        RequirementParsingRow.objects.using(alias)
        .filter(workspace_id=workspace, document_id=OuterRef("business_id"), deleted=False)
        .exclude(state="SUCCEEDED")
    )
    return RequirementDocumentRow.objects.using(alias).filter(
        ~Exists(unavailable), workspace_id=workspace, deleted=False
    )


class RequirementFilters(TypedDict, total=False):
    """Keep optional parameters explicit for list_requirement_documents callers."""

    parsed_only: bool
    parse_statuses: tuple[str, ...]
    submitter_ids: tuple[str, ...]


def _filtered_documents(
    alias: str, workspace: str, page: Page, options: RequirementFilters
) -> QuerySet[RequirementDocumentRow]:
    """Resolve parsing state and search on the full authorized set before slicing the page."""
    records = (
        parsed_documents(alias, workspace)
        if options.get("parsed_only", False)
        else RequirementDocumentRow.objects.using(alias).filter(
            workspace_id=workspace, deleted=False
        )
    )
    if options.get("submitter_ids", ()):
        records = records.filter(
            created_by__in=[f"USER:{user.lower()}" for user in options.get("submitter_ids", ())]
        )
    if any(field.lstrip("-") == "parse_status" for field in page.sort):
        public_state = (
            RequirementParsingRow.objects.using(alias)
            .filter(workspace_id=workspace, document_id=OuterRef("business_id"), deleted=False)
            .annotate(
                public=Case(
                    When(state="FAILED", then=Value("FAILED")),
                    When(state="SUCCEEDED", then=Value("PARSED")),
                    default=Value("PENDING"),
                    output_field=CharField(),
                )
            )
        )
        records = records.alias(
            parse_status=Coalesce(Subquery(public_state.values("public")[:1]), Value("PARSED"))
        )
    statuses = options.get("parse_statuses", ())
    if statuses:
        matching = [key for key, status in _PUBLIC_STATES.items() if status in statuses]
        parsing = RequirementParsingRow.objects.using(alias).filter(
            workspace_id=workspace, document_id=OuterRef("business_id"), deleted=False
        )
        # Revisions imported before the parsing worker have no state row and are parsed.
        if "PARSED" in statuses:
            records = records.filter(~Exists(parsing.exclude(state__in=matching)))
        else:
            records = records.filter(Exists(parsing.filter(state__in=matching)))
    if page.q:
        needle = page.q.lower()
        records = records.alias(
            search_key=Lower("key"), search_name=Lower("source_name"), search_title=Lower("title")
        ).filter(
            Q(search_key__contains=needle)
            | Q(search_name__contains=needle)
            | Q(search_title__contains=needle)
        )
    return records


def list_requirement_documents(
    alias: str,
    workspace: str,
    page: Page,
    **options: Unpack[RequirementFilters],
) -> dict[str, Any]:
    """Read the requested revision page, searching only within the authorized workspace."""
    records = _filtered_documents(alias, workspace, page, options)
    total = records.count()
    start = (page.page - 1) * page.size
    if start >= total:
        return page.result([], total)
    attachments = (
        RequirementAttachmentRow.objects.using(alias)
        .filter(document_id=OuterRef("id"), deleted=False)
        .values("document_id")
        .annotate(amount=Count("id"))
    )
    # The detail drawer includes links from earlier revisions of the same requirement.
    # A case can have multiple published versions and source locations in those links.
    cases = (
        RequirementCaseLinkRow.objects.using(alias)
        .filter(
            workspace_id=workspace,
            deleted=False,
            document__workspace_id=workspace,
            document__deleted=False,
            document__key=OuterRef("key"),
            document__revision__lte=OuterRef("revision"),
            case_version__workspace_id=workspace,
        )
        .values("workspace_id")
        .annotate(amount=Count("case_version__resource_id", distinct=True))
    )
    rows = (
        records.defer("source_fragments")
        .annotate(
            attachment_count=Coalesce(Subquery(attachments.values("amount")), 0),
            linked_case_count=Coalesce(Subquery(cases.values("amount")), 0),
        )
        .order_by(*page.ordering())[start : start + page.size]
    )
    items = _project_documents(alias, workspace, rows)
    return page.result(items, total)


def _project_documents(
    alias: str, workspace: str, rows: QuerySet[RequirementDocumentRow]
) -> list[dict[str, Any]]:
    """Resolve submitter labels and current parsing state for just the selected revisions."""
    states = dict(
        RequirementParsingRow.objects.using(alias)
        .filter(
            workspace_id=workspace, document_id__in=[row.business_id for row in rows], deleted=False
        )
        .values_list("document_id", "state")
    )
    employee_ids = {
        row.created_by.removeprefix("USER:") for row in rows if row.created_by.startswith("USER:")
    }
    importers = {
        f"USER:{employee_id}": {"id": employee_id, "displayName": name}
        for employee_id, name in EmployeeRow.objects.using(alias)
        .filter(business_id__in=employee_ids)
        .values_list("business_id", "display_name")
    }
    items = []
    for row in rows:
        item = _metadata(row)
        item.update(
            parseStatus=_public_state(states.get(row.business_id)),
            attachmentCount=row.attachment_count,
            linkedCaseCount=row.linked_case_count,
        )
        if importer := importers.get(row.created_by):
            item["importedBy"] = importer
        items.append(item)
    return items


class DocumentOptions(TypedDict, total=False):
    """Keep optional parameters explicit for get_requirement_document callers."""

    originals: bool
    allow_pending: bool
    for_agent: bool


def get_requirement_document(
    alias: str,
    workspace: str,
    document: str,
    **options: Unpack[DocumentOptions],
) -> dict[str, Any]:
    """Retrieve exact source evidence by immutable revision ID."""
    row = (
        RequirementDocumentRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=document.lower(), deleted=False)
        .first()
    )
    if row is None:
        raise Problem(404, "REQUIREMENT_DOCUMENT_NOT_FOUND", "Requirement document not found")
    parsing = get_parsing(alias, workspace, row.business_id)
    status = _public_state(parsing.state if parsing else None)
    result = {**_metadata(row), "parseStatus": status}
    if status == "PARSED":
        if parsing is None:
            # Immutable pre-worker imports already contain the source-located extraction.
            lines = row.source_fragments.get("lines")
            original = (
                "\n".join(line["text"] for line in lines)
                if lines is not None
                else "\n\n".join(
                    OriginalSource(
                        row.source_name, row.source_format, b"", row.source_fragments
                    ).located_text()
                )
            )
            automatic = f"# {row.title or row.source_name}\n\n{row.source_name}\n\n{original}"
        else:
            automatic = parsing.automatic_text
        result.update(
            source=row.source_fragments,
            markdown=(parsing.manual_text if parsing else "") or automatic,
        )
        if options.get("for_agent", False) and parsing and parsing.manual_text:
            # Ground the Agent in the accepted edit. Frozen locations remain available for linking.
            result.pop("source")
        if options.get("allow_pending", False):
            result.update(
                automaticMarkdown=automatic, editRevision=parsing.edit_revision if parsing else 0
            )
            if parsing and parsing.manual_text:
                result["editedMarkdown"] = parsing.manual_text
    elif not options.get("allow_pending", False):
        raise Problem(
            409, "REQUIREMENT_NOT_PARSED", "Only parsed requirement revisions can be used"
        )
    elif parsing and parsing.error_code:
        result["parseErrorCode"] = parsing.error_code
    if options.get("originals", False):
        attachments = (
            RequirementAttachmentRow.objects.using(alias)
            .filter(document=row, deleted=False)
            .order_by("id")
            .values_list("business_id", "name")
        )
        files = [
            {"attachmentId": attachment_id, "name": name} for attachment_id, name in attachments
        ]
        result.update(originalAvailable=bool(files), originals=files)
    return result


def _save_originals(
    alias: str,
    settings: Settings,
    row: RequirementDocumentRow,
    originals: list[OriginalSource],
    actor: str,
) -> None:
    """Preserve source order and the legacy single-file identifier within the import transaction."""
    identifier = row.business_id
    workspace = row.workspace_id
    for index, original in enumerate(originals):
        attachment_id = (
            identifier if len(originals) == 1 else str(uuid5(UUID(identifier), str(index)))
        )
        attachment = RequirementAttachmentRow.objects.using(alias).create(
            document=row,
            business_id=attachment_id,
            name=original.name,
            **attachment_fields(settings, workspace, "requirement", attachment_id, original.raw),
            created_by=actor,
            updated_by=actor,
        )
        schedule_publication(alias, settings, attachment)


def _import_receipt(
    alias: str, previous: RequirementDocumentRow, intent: tuple[str, str, str, str, str]
) -> dict[str, Any]:
    """Refuse conflicting request keys even after a revision has been parsed or edited."""
    if (
        previous.key,
        previous.title or previous.source_name,
        previous.source_name,
        previous.source_format,
        previous.content_hash,
    ) != intent:
        raise Problem(
            409, "IDEMPOTENCY_CONFLICT", "This request ID already represents different intent"
        )
    parsing = get_parsing(alias, previous.workspace_id, previous.business_id)
    return {
        **_metadata(previous),
        # Replay the import receipt; completion and edits are read from the detail endpoint.
        "parseStatus": (
            "PARSED"
            if parsing is None or (parsing.state == "SUCCEEDED" and not parsing.attempt_count)
            else "PENDING"
        ),
    }


def import_requirement_document(
    alias: str, settings: Settings, workspace: str, employee: str, data: dict[str, Any]
) -> dict[str, Any]:
    """Store a new document revision under the installation write lock.

    Replaying the employee request returns the original revision, even after a newer import.
    """
    originals, source_format, digest, fragments = stage_requirement_sources(
        [data["file"]] if "file" in data else data["files"]
    )
    key = data["key"]
    title = data.get("title", originals[0].name)
    if not isinstance(title, str) or not title.strip() or len(title) > 200:
        raise Problem(400, "INVALID_REQUEST", "Requirement title must contain 1 to 200 characters")
    if "title" in data:
        title = title.strip()
    identifier = str(
        uuid5(
            NAMESPACE_URL, f"veriq:requirement:{workspace}:{employee}:{data['requestId'].lower()}"
        )
    )
    previous = (
        RequirementDocumentRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=identifier, deleted=False)
        .first()
    )
    if previous is not None:
        return _import_receipt(
            alias, previous, (key, title, originals[0].name, source_format, digest)
        )
    actor = "USER:" + employee
    row = RequirementDocumentRow.objects.using(alias).create(
        workspace_id=workspace,
        business_id=identifier,
        key=key,
        title=title,
        revision=_next_revision(alias, workspace, key),
        source_name=originals[0].name,
        source_format=source_format,
        content_hash=digest,
        source_fragments=fragments,
        created_at=database_utc(alias),
        created_by=actor,
        updated_by=actor,
    )
    create_pending(alias, row, actor)
    _save_originals(alias, settings, row, originals, actor)
    record_domain_audit(
        alias, actor, "requirement.imported", identifier, actor_id=employee, workspace_id=workspace
    )
    return {**_metadata(row), "parseStatus": "PENDING"}


def _next_revision(alias: str, workspace: str, key: str) -> int:
    """Allocate the next revision while the caller holds the installation write lock."""
    latest = (
        RequirementDocumentRow.objects.using(alias)
        .filter(workspace_id=workspace, key=key)
        .order_by("-revision")
        .values_list("revision", flat=True)
        .first()
    )
    return (latest or 0) + 1
