"""Import and read immutable test requirements through shared workspace operations."""

import base64
from hashlib import sha256
import json
from typing import Any
import unicodedata
from uuid import NAMESPACE_URL, uuid5

from django.db.models import Q
from django.db.models.functions import Lower

from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.core.upload_limits import ATTACHMENT_FILE_BYTES
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.resources.models import RequirementDocumentRow
from srv.resources.services.requirements_docx import DOCX_MEDIA_TYPE, extract_docx
from srv.resources.services.requirements_spreadsheet import EXCEL_MEDIA_TYPE, extract_spreadsheet
from srv.resources.services.requirements_xmind import extract_xmind
from srv.transport.pagination import Page

SOURCE_TEXT_LIMIT = 24 * 1024
XMIND_MEDIA_TYPE = "application/x-xmind"


def _invalid_source() -> Problem:
    return Problem(
        422, "REQUIREMENT_SOURCE_INVALID", "Select a valid Markdown, Excel, Word or XMind document"
    )


def _source(upload: dict[str, str]) -> tuple[str, str, dict[str, Any]]:
    name, media_type = upload["name"], upload["mediaType"]
    if (
        "/" in name
        or "\\" in name
        or any(unicodedata.category(char).startswith("C") for char in name)
    ):
        raise _invalid_source()
    try:
        source = base64.b64decode(upload["dataBase64"], validate=True)
    except ValueError:
        raise _invalid_source() from None
    if not source:
        raise _invalid_source()
    if len(source) > ATTACHMENT_FILE_BYTES:
        raise Problem(
            413, "REQUIREMENT_SOURCE_LIMIT", "The source document exceeds the import limits"
        )
    digest = sha256(source).hexdigest()
    if media_type == EXCEL_MEDIA_TYPE and name.lower().endswith(".xlsx"):
        return (
            "XLSX",
            digest,
            {"worksheets": json.loads(extract_spreadsheet(source, SOURCE_TEXT_LIMIT))},
        )
    if media_type == DOCX_MEDIA_TYPE and name.lower().endswith(".docx"):
        return "DOCX", digest, {"lines": extract_docx(source, SOURCE_TEXT_LIMIT)}
    if media_type == XMIND_MEDIA_TYPE and name.lower().endswith(".xmind"):
        return "XMIND", digest, {"lines": extract_xmind(source, SOURCE_TEXT_LIMIT)}
    if media_type != "text/markdown" or not name.lower().endswith((".md", ".markdown")):
        raise _invalid_source()
    if len(source) > SOURCE_TEXT_LIMIT:
        raise Problem(
            413, "REQUIREMENT_SOURCE_LIMIT", "The source document exceeds the import limits"
        )
    try:
        text = source.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise _invalid_source() from None
    if not text.strip() or any(
        unicodedata.category(char) == "Cc" and char not in "\r\n\t" for char in text
    ):
        raise _invalid_source()
    return (
        "MARKDOWN",
        digest,
        {
            "lines": [
                {"line": line, "text": value}
                for line, value in enumerate(text.splitlines(), 1)
                if value.strip()
            ]
        },
    )


def _metadata(row: RequirementDocumentRow) -> dict[str, Any]:
    return {
        "documentId": row.business_id,
        "key": row.key,
        "revision": row.revision,
        "sourceName": row.source_name,
        "sourceFormat": row.source_format,
        "sha256": row.content_hash,
        "createdAt": stamp(row.created_at),
    }


def list_requirement_documents(alias: str, workspace: str, page: Page) -> dict[str, Any]:
    """Read the requested revision page, searching only within the authorized workspace."""
    records = RequirementDocumentRow.objects.using(alias).filter(
        workspace_id=workspace, deleted=False
    )
    if page.q:
        needle = page.q.lower()
        records = records.alias(search_key=Lower("key"), search_name=Lower("source_name")).filter(
            Q(search_key__contains=needle) | Q(search_name__contains=needle)
        )
    total = records.count()
    start = (page.page - 1) * page.size
    rows = (
        records.defer("source_fragments").order_by("-created_at", "-id")[start : start + page.size]
        if start < total
        else ()
    )
    return page.result([_metadata(row) for row in rows], total)


def get_requirement_document(alias: str, workspace: str, document: str) -> dict[str, Any]:
    """Retrieve exact source evidence by immutable revision ID."""
    row = (
        RequirementDocumentRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=document.lower(), deleted=False)
        .first()
    )
    if row is None:
        raise Problem(404, "REQUIREMENT_DOCUMENT_NOT_FOUND", "Requirement document not found")
    return {**_metadata(row), "source": row.source_fragments}


def import_requirement_document(
    alias: str, workspace: str, employee: str, data: dict[str, Any]
) -> dict[str, Any]:
    """Store a new document revision under the installation write lock.

    Replaying the employee request returns the original revision, even after a newer import.
    """
    source_format, digest, fragments = _source(data["file"])
    key, name = data["key"], data["file"]["name"]
    identifier = str(
        uuid5(
            NAMESPACE_URL, f"veriq:requirement:{workspace}:{employee}:{data['requestId'].lower()}"
        )
    )
    rows = RequirementDocumentRow.objects.using(alias)
    previous = rows.filter(workspace_id=workspace, business_id=identifier, deleted=False).first()
    if previous is not None:
        if (previous.key, previous.source_name, previous.source_format, previous.content_hash) != (
            key,
            name,
            source_format,
            digest,
        ):
            raise Problem(
                409, "IDEMPOTENCY_CONFLICT", "This request ID already represents different intent"
            )
        return _metadata(previous)
    latest = (
        rows.filter(workspace_id=workspace, key=key)
        .order_by("-revision")
        .values_list("revision", flat=True)
        .first()
    )
    actor = "USER:" + employee
    row = rows.create(
        workspace_id=workspace,
        business_id=identifier,
        key=key,
        revision=(latest or 0) + 1,
        source_name=name,
        source_format=source_format,
        content_hash=digest,
        source_fragments=fragments,
        created_at=database_utc(alias),
        created_by=actor,
        updated_by=actor,
    )
    record_domain_audit(
        alias, actor, "requirement.imported", identifier, actor_id=employee, workspace_id=workspace
    )
    return _metadata(row)
