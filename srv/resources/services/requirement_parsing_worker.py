"""Process leased requirement revisions and publish their complete, attributable Markdown."""

import asyncio
from functools import partial
from dataclasses import dataclass
from logging import WARNING
from pathlib import PurePath

from django.db import DatabaseError

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.ai.models import AiGenerationRow
from srv.ai.providers import ModelReply, ProviderGateway
from srv.config.settings import Settings
from srv.core.log import log
from srv.core.problem import Problem
from srv.persistence.attachment_storage import read_original
from srv.persistence.django_orm import orm_alias, run_orm_connection, run_orm_transaction
from srv.resources.models import RequirementAttachmentRow, RequirementDocumentRow
from srv.resources.services.requirement_import_sources import ordered_source_digest
from srv.resources.services.requirement_parsing_model import (
    PURPOSE,
    ModelRequest,
    ParsingCall,
    cycle_request_id,
    default_provider,
    interrupt_cycle,
    reserve_call,
    settle_usage,
    transcriptions,
)
from srv.resources.services.requirement_test_plan import merge_markdown
from srv.resources.services.requirement_parsing_sources import (
    EvidenceFile,
    extract_original,
)
from srv.resources.services.requirement_parsing_store import (
    PARSING_TEXT_LIMIT,
    ParsingClaim,
    claim_current,
    claim_next,
    finish_claim,
)
from srv.workspaces.services.access_orm import authorize_workspace_member


@dataclass(frozen=True)
class Revision:
    """Original identities, immutable title and importing employee fixed for one parse."""

    employee: str
    title: str
    attachments: tuple[tuple[str, str, str, int], ...]


def _snapshot(alias: str, claim: ParsingClaim) -> Revision:
    if not claim_current(alias, claim):
        raise Problem(409, "REQUIREMENT_PARSE_LEASE_EXPIRED", "The parsing lease has expired")
    doc = (
        RequirementDocumentRow.objects.using(alias)
        .filter(workspace_id=claim.workspace, business_id=claim.document_id, deleted=False)
        .only("id", "created_by", "title", "source_name", "content_hash")
        .first()
    )
    if doc is None:
        raise Problem(404, "REQUIREMENT_DOCUMENT_NOT_FOUND", "Requirement no longer exists")
    employee = doc.created_by.removeprefix("USER:")
    if (
        not doc.created_by.startswith("USER:")
        or not EmployeeRow.objects.using(alias)
        .filter(business_id=employee, disabled=False)
        .exists()
    ):
        raise Problem(403, "WORKSPACE_FORBIDDEN", "The importing employee is no longer active")
    authorize_workspace_member(alias, employee, claim.workspace, Permission.EDIT, write=True)
    files = tuple(
        RequirementAttachmentRow.objects.using(alias)
        .filter(document=doc, deleted=False)
        .order_by("id")
        .values_list("business_id", "name", "sha256", "size_bytes")
    )
    if not 1 <= len(files) <= 10:
        raise Problem(422, "REQUIREMENT_PARSE_INCOMPLETE", "Revision originals are unavailable")
    manifest = []
    for _, name, digest, _ in files:
        suffix = PurePath(name).suffix[1:].upper()
        manifest.append((name, "MARKDOWN" if suffix == "MD" else suffix, digest))
    if ordered_source_digest(manifest) != doc.content_hash:
        raise Problem(409, "REQUIREMENT_SOURCE_CHANGED", "The ordered revision originals changed")
    return Revision(employee, doc.title or doc.source_name, files)


def _check(
    alias: str,
    settings: Settings,
    claim: ParsingClaim,
    revision: Revision,
    call: ParsingCall | None = None,
) -> None:
    if _snapshot(alias, claim) != revision:
        raise Problem(409, "REQUIREMENT_SOURCE_CHANGED", "Revision originals changed")
    if call is not None:
        if (
            not AiGenerationRow.objects.using(alias)
            .filter(
                workspace_id=claim.workspace,
                business_id=call.generation,
                purpose=PURPOSE,
                status="RUNNING",
            )
            .exists()
        ):
            raise Problem(409, "REQUIREMENT_MODEL_INTERRUPTED", "The model call has ended")
        provider = default_provider(alias, claim.workspace, settings)
        if provider.business_id != call.provider or provider.revision != call.revision:
            raise Problem(
                409, "AI_PROVIDER_CHANGED", "The selected provider changed during parsing"
            )


def _attachment(
    alias: str, claim: ParsingClaim, revision: Revision, identifier: str
) -> RequirementAttachmentRow:
    if _snapshot(alias, claim) != revision:
        raise Problem(409, "REQUIREMENT_SOURCE_CHANGED", "Revision originals changed")
    return RequirementAttachmentRow.objects.using(alias).get(
        business_id=identifier,
        document__business_id=claim.document_id,
        document__workspace_id=claim.workspace,
        deleted=False,
        document__deleted=False,
    )


def _reserve(
    alias: str,
    settings: Settings,
    claim: ParsingClaim,
    revision: Revision,
    documents: list[EvidenceFile],
) -> ParsingCall:
    _check(alias, settings, claim, revision)
    request_id = cycle_request_id(claim.document_id, claim.parse_cycle)
    if (
        AiGenerationRow.objects.using(alias)
        .filter(workspace_id=claim.workspace, request_id=request_id)
        .exists()
    ):
        raise Problem(409, "REQUIREMENT_MODEL_INTERRUPTED", "The request ID is already in use")
    request = ModelRequest(claim.workspace, revision.employee, request_id, documents)
    return reserve_call(alias, settings, request)


@dataclass(frozen=True)
class ParseResult:
    """One all-files result, with the associated model attempt when recovery was necessary."""

    documents: list[EvidenceFile]
    call: ParsingCall | None
    reply: ModelReply | None
    refusal: str


def _publish(
    alias: str,
    settings: Settings,
    claim: ParsingClaim,
    revision: Revision,
    result: ParseResult,
) -> None:
    error = result.refusal
    text = ""
    try:
        _check(alias, settings, claim, revision, result.call)
        if not error:
            notes = transcriptions(result.call, result.reply) if result.call else {}
            text = merge_markdown(revision.title, result.documents, notes)
            if len(text) > PARSING_TEXT_LIMIT:
                raise Problem(
                    413, "REQUIREMENT_SOURCE_LIMIT", "Merged Markdown exceeds the text limit"
                )
    except Problem as problem:
        error = problem.code
    if result.call:
        settle_usage(alias, result.call, result.reply, error, unsent=bool(result.refusal))
    finish_claim(alias, claim, text="" if error else text, error_code=error)


def _start(alias: str, claim: ParsingClaim) -> Revision | None:
    """Reconcile a previous lease before any access checks or external original reads."""
    if not claim_current(alias, claim):
        return None
    if interrupt_cycle(alias, claim.workspace, claim.document_id, claim.parse_cycle):
        finish_claim(alias, claim, error_code="REQUIREMENT_MODEL_INTERRUPTED")
        return None
    return _snapshot(alias, claim)


async def _process(alias: str, settings: Settings, claim: ParsingClaim) -> None:
    revision = await run_orm_transaction(
        alias, lambda: _start(alias, claim), lock_installation=True
    )
    if revision is None:
        return
    documents = []
    for identifier, name, _, _ in revision.attachments:
        row = await run_orm_transaction(
            alias,
            partial(_attachment, alias, claim, revision, identifier),
            lock_installation=True,
        )
        raw = await asyncio.to_thread(read_original, settings, row)
        documents.append(await asyncio.to_thread(extract_original, name, raw))
    call = None
    reply = None
    refusal = ""
    if any(doc.needs_model for doc in documents):
        call = await run_orm_transaction(
            alias,
            lambda: _reserve(alias, settings, claim, revision, documents),
            lock_installation=True,
        )
        try:
            await run_orm_transaction(
                alias,
                lambda: _check(alias, settings, claim, revision, call),
                lock_installation=True,
            )
        except Problem as problem:
            refusal = problem.code
        else:
            try:
                reply = await asyncio.wait_for(
                    ProviderGateway(call.config, call.key).generate(call.draft), timeout=35
                )
            # Adapter errors can carry source material and credentials.
            except Exception:  # pylint: disable=broad-exception-caught
                reply = ModelReply(None, None, None, "AI_PROVIDER_ERROR")
    result = ParseResult(documents, call, reply, refusal)
    await run_orm_transaction(
        alias,
        lambda: _publish(alias, settings, claim, revision, result),
        lock_installation=True,
    )


async def advance_requirement_parsing(settings: Settings) -> bool:
    """Advance at most one revision, preserving a failed batch as a retryable unit."""
    alias = orm_alias(settings)
    claim = await run_orm_connection(alias, lambda: claim_next(alias))
    if claim is None:
        return False
    try:
        await _process(alias, settings, claim)
    except DatabaseError:
        # A failed database phase can be retried by a later worker under the lease policy.
        raise
    except Problem as problem:
        code = problem.code
        await run_orm_transaction(
            alias, lambda: finish_claim(alias, claim, error_code=code), lock_installation=True
        )
    # Unexpected parser failures must release the claim through the failure path.
    except Exception:  # pylint: disable=broad-exception-caught
        # Isolate unexpected parser failures to this revision without logging document content.
        log("_undef", "requirements.parse_error", level=WARNING)
        await run_orm_transaction(
            alias,
            lambda: finish_claim(alias, claim, error_code="REQUIREMENT_PARSE_FAILED"),
            lock_installation=True,
        )
    return True


async def serve_requirement_parsing(settings: Settings) -> None:
    """Resume scanning after transient database failures and reclaim expired leases."""
    log("_undef", "requirements.parse_worker_started")
    while True:
        try:
            if await advance_requirement_parsing(settings):
                continue
        except DatabaseError:
            log("_undef", "requirements.parse_deferred", level=WARNING)
        await asyncio.sleep(2)
