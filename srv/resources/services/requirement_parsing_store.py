"""Persist parsing work and Markdown edits against an exact workspace requirement revision."""

from dataclasses import dataclass
from datetime import timedelta
import re
from uuid import uuid4

from django.db import transaction
from django.db.models import Q, QuerySet

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc, lock_native_installation
from srv.persistence.optional_values import ABSENT_TIME
from srv.resources.models import RequirementDocumentRow, RequirementParsingRow
from srv.resources.services.requirement_parsing_model import interrupt_cycle
from srv.workspaces.services.access_orm import authorize_workspace_member

PARSING_TEXT_LIMIT = 65_536
_LEASE = timedelta(minutes=20)
_MAX_CLAIMS = 3
_WORKER = "SYSTEM:REQUIREMENT_PARSING"


@dataclass(frozen=True)
class ParsingClaim:
    """Fence an out-of-transaction parse to the worker's exact revision and lease."""

    workspace: str
    document_id: str
    token: str
    parse_cycle: int


def create_pending(
    alias: str, document_row: RequirementDocumentRow, actor: str
) -> RequirementParsingRow:
    """Enqueue a newly created document in its import transaction."""
    return RequirementParsingRow.objects.using(alias).create(
        workspace_id=document_row.workspace_id,
        document=document_row,
        state="PENDING",
        created_by=actor,
        updated_by=actor,
    )


def _rows(alias: str) -> QuerySet[RequirementParsingRow]:
    return RequirementParsingRow.objects.using(alias).filter(deleted=False, document__deleted=False)


def get_parsing(alias: str, workspace: str, document_id: str) -> RequirementParsingRow | None:
    """Read the parser record for a verified workspace revision; historical revisions have no row."""
    return _rows(alias).filter(workspace_id=workspace, document_id=document_id).first()


def claim_next(alias: str) -> ParsingClaim | None:
    """Claim one runnable task, using MySQL time and fencing expired workers."""
    runnable = _rows(alias).filter(
        Q(state="PENDING") | Q(state="RUNNING", lease_until__lte=database_utc(alias))
    )
    if not runnable.exists():
        return None
    with transaction.atomic(using=alias):
        lock_native_installation(alias)
        now = database_utc(alias)
        candidates = (
            runnable.select_for_update(skip_locked=True, of=("self",))
            .only("id", "workspace_id", "document_id", "attempt_count", "parse_cycle")
            .order_by("id")
        )
        for _ in range(16):
            row = candidates.first()
            if row is None:
                return None
            if row.attempt_count >= _MAX_CLAIMS:
                interrupt_cycle(alias, row.workspace_id, row.document_id, row.parse_cycle)
                row.state, row.error_code = "FAILED", "REQUIREMENT_PARSE_LEASE_EXPIRED"
                row.lease_token, row.lease_until = "", ABSENT_TIME
                row.updated_by = _WORKER
                row.save(
                    using=alias,
                    update_fields=[
                        "state",
                        "error_code",
                        "lease_token",
                        "lease_until",
                        "updated_by",
                    ],
                )
                continue
            row.state, row.lease_token, row.lease_until = "RUNNING", str(uuid4()), now + _LEASE
            row.attempt_count += 1
            row.updated_by = _WORKER
            row.save(
                using=alias,
                update_fields=[
                    "state",
                    "lease_token",
                    "lease_until",
                    "attempt_count",
                    "updated_by",
                ],
            )
            return ParsingClaim(row.workspace_id, row.document_id, row.lease_token, row.parse_cycle)
    return None


def _claim_rows(alias: str, claim: ParsingClaim) -> QuerySet[RequirementParsingRow]:
    return _rows(alias).filter(
        workspace_id=claim.workspace,
        document_id=claim.document_id,
        state="RUNNING",
        lease_token=claim.token,
        parse_cycle=claim.parse_cycle,
    )


def claim_current(alias: str, claim: ParsingClaim) -> bool:
    """Check the leased revision and token before external work."""
    return _claim_rows(alias, claim).filter(lease_until__gt=database_utc(alias)).exists()


def _validate_text(text: str) -> None:
    if not isinstance(text, str) or not text.strip() or len(text) > PARSING_TEXT_LIMIT:
        raise Problem(400, "INVALID_REQUEST", "Markdown is blank or exceeds the text limit")


def finish_claim(alias: str, claim: ParsingClaim, *, text: str = "", error_code: str = "") -> bool:
    """Publish a verified success or failure only while this claim is current."""
    if error_code:
        if text or not re.fullmatch(r"[A-Z][A-Z0-9_]{0,99}", error_code):
            raise ValueError("Invalid parsing failure")
    else:
        _validate_text(text)
    with transaction.atomic(using=alias):
        row = _claim_rows(alias, claim).select_for_update(of=("self",)).first()
        if row is None or row.lease_until <= database_utc(alias):
            return False
        if error_code:
            interrupt_cycle(alias, claim.workspace, claim.document_id, claim.parse_cycle)
        row.state = "FAILED" if error_code else "SUCCEEDED"
        row.automatic_text, row.error_code = text, error_code
        row.lease_token, row.lease_until, row.updated_by = "", ABSENT_TIME, _WORKER
        row.save(
            using=alias,
            update_fields=[
                "state",
                "automatic_text",
                "error_code",
                "lease_token",
                "lease_until",
                "updated_by",
            ],
        )
    return True


def retry_parsing(
    alias: str, workspace: str, document_id: str, employee: str
) -> RequirementParsingRow:
    """Queue a failed revision for a new bounded claim cycle in the authorized write transaction."""
    with transaction.atomic(using=alias):
        authorize_workspace_member(alias, employee, workspace, Permission.EDIT, write=True)
        row = (
            _rows(alias)
            .select_for_update()
            .filter(workspace_id=workspace, document_id=document_id)
            .first()
        )
        if row is None or row.state != "FAILED":
            raise Problem(409, "REQUIREMENT_PARSE_NOT_FAILED", "Only failed parses can be retried")
        actor = f"USER:{employee}"
        # Older workers could fail a revision before reconciling the last reservation.
        interrupt_cycle(alias, workspace, document_id, row.parse_cycle)
        row.state, row.error_code, row.attempt_count, row.updated_by = "PENDING", "", 0, actor
        row.parse_cycle += 1
        row.save(
            using=alias,
            update_fields=["state", "error_code", "attempt_count", "parse_cycle", "updated_by"],
        )
        record_domain_audit(
            alias,
            actor,
            "requirement.parse_retried",
            document_id,
            actor_id=employee,
            workspace_id=workspace,
        )
    return row


@dataclass(frozen=True, repr=False)
class MarkdownEdit:
    """Bind the replacement text to its exact edit revision and optional historical source."""

    expected_revision: int
    text: str
    legacy_text: str | None = None


def save_manual(
    alias: str,
    workspace: str,
    document_id: str,
    employee: str,
    edit: MarkdownEdit,
) -> RequirementParsingRow:
    """Save a complete edit while locking its parent, including the first edit of a historic revision."""
    text, expected_revision, legacy_text = edit.text, edit.expected_revision, edit.legacy_text
    _validate_text(text)
    if (
        not isinstance(expected_revision, int)
        or isinstance(expected_revision, bool)
        or expected_revision < 0
    ):
        raise Problem(400, "INVALID_REQUEST", "A nonnegative edit revision is required")
    with transaction.atomic(using=alias):
        authorize_workspace_member(alias, employee, workspace, Permission.EDIT, write=True)
        doc = (
            RequirementDocumentRow.objects.using(alias)
            .select_for_update()
            .only("id", "business_id", "workspace_id")
            .filter(
                workspace_id=workspace,
                business_id=document_id,
                deleted=False,
            )
            .first()
        )
        if doc is None:
            raise Problem(404, "REQUIREMENT_DOCUMENT_NOT_FOUND", "Requirement document not found")
        row = (
            RequirementParsingRow.objects.using(alias)
            .select_for_update()
            .filter(
                workspace_id=workspace,
                document_id=document_id,
            )
            .first()
        )
        actor = f"USER:{employee}"
        if row is None:
            if legacy_text is None:
                raise Problem(
                    409, "REQUIREMENT_PARSE_NOT_READY", "Historical parsed text is required"
                )
            row = RequirementParsingRow(
                workspace_id=workspace,
                document=doc,
                state="SUCCEEDED",
                automatic_text=legacy_text,
                created_by=actor,
            )
        if row.deleted or row.state != "SUCCEEDED":
            raise Problem(409, "REQUIREMENT_PARSE_NOT_READY", "Parsing must finish before editing")
        if row.edit_revision != expected_revision:
            raise Problem(409, "REVISION_CONFLICT", "The parsed document changed")
        row.manual_text, row.edit_revision, row.updated_by = text, expected_revision + 1, actor
        if row.pk is None:
            row.save(using=alias, force_insert=True)
        else:
            row.save(using=alias, update_fields=["manual_text", "edit_revision", "updated_by"])
        record_domain_audit(
            alias,
            actor,
            "requirement.parse_edited",
            document_id,
            actor_id=employee,
            workspace_id=workspace,
        )
    return row
