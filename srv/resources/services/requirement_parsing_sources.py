"""Stage immutable imports and build a source-addressed Markdown document from all originals."""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
from pathlib import PurePath
import re
from typing import TYPE_CHECKING, Any

from srv.core.problem import Problem
from srv.core.upload_limits import ATTACHMENT_BATCH_COUNT
from srv.resources.services.requirement_archives import NoExtractedText
from srv.resources.services.requirement_import_sources import (
    OriginalSource,
    extract_upload,
    revision_source,
)
from srv.resources.services.requirement_parsing_images import document_images
from srv.resources.services.requirements_docx import DOCX_MEDIA_TYPE
from srv.resources.services.requirements_spreadsheet import EXCEL_MEDIA_TYPE

if TYPE_CHECKING:
    from srv.ai.providers import ModelImage

MEDIA_TYPES = {
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".xlsx": EXCEL_MEDIA_TYPE,
    ".docx": DOCX_MEDIA_TYPE,
    ".xmind": "application/x-xmind",
}
_UNREADABLE = {
    "[Embedded Word content requires review]",
    "[Formula result unavailable]",
    "[Spreadsheet cell error]",
}


def readable_text(text: str) -> str:
    """Remove parser status markers so model quotations contain actual document material."""
    for marker in _UNREADABLE:
        text = text.replace(marker, "")
    return text.strip()


def stage_requirement_sources(
    uploads: list[dict[str, str]],
) -> tuple[list[OriginalSource], str, str, dict[str, Any]]:
    """Preserve import anchors and digests, including valid packages with no visible text."""

    if not 1 <= len(uploads) <= ATTACHMENT_BATCH_COUNT:
        raise Problem(400, "INVALID_REQUEST", "Select one to ten requirement files")
    originals = []
    for upload in uploads:
        try:
            item = OriginalSource(upload["name"], *extract_upload(upload))
        except NoExtractedText:
            # The parser has already validated filename, decoded size, package and source structure.
            is_sheet = upload["mediaType"] == EXCEL_MEDIA_TYPE
            item = OriginalSource(
                upload["name"],
                "XLSX" if is_sheet else "DOCX",
                base64.b64decode(upload["dataBase64"], validate=True),
                {"worksheets": []} if is_sheet else {"lines": []},
            )
        originals.append(item)
    return originals, *revision_source(originals)


@dataclass(frozen=True)
class EvidenceFile:
    """Visible, located material from one immutable upload in its original order."""

    name: str
    rows: list[tuple[str, str]]
    images: dict[str, ModelImage]
    needs_model: bool
    worksheets: list[dict[str, Any]] = field(default_factory=list)


def extract_original(name: str, raw: bytes) -> EvidenceFile:
    """Reopen verified original bytes, then classify their located text and visible images."""

    media_type = MEDIA_TYPES.get(PurePath(name).suffix.lower())
    if not media_type:
        raise Problem(422, "REQUIREMENT_SOURCE_INVALID", "Unsupported original")
    originals, _, _, _ = stage_requirement_sources(
        [{"name": name, "mediaType": media_type, "dataBase64": base64.b64encode(raw).decode()}]
    )
    item = originals[0]
    rows = [(f"L{line['line']}", str(line["text"])) for line in item.fragments.get("lines", ())]
    for sheet in item.fragments.get("worksheets", ()):
        for row in sheet["rows"]:
            rows.extend((f"{sheet['sheet']}!{cell}", text) for cell, text in row.items())
    images = document_images(item.format, raw)
    readable = " ".join(text for _, text in rows)
    incomplete = any(marker in readable for marker in _UNREADABLE)
    useful = readable_text(readable)
    if item.format == "XMIND":
        useful = useful.replace("Untitled topic", "").replace("Untitled sheet", "")
    if item.format == "MARKDOWN":
        # Headings and link destinations alone do not establish a requirement.
        useful = "\n".join(text for _, text in rows if not text.lstrip().startswith("#"))
        useful = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", useful)
    signal = sum(char.isalnum() for char in useful)
    return EvidenceFile(
        name,
        rows,
        images,
        bool(images) or incomplete or signal < 8,
        item.fragments.get("worksheets", []),
    )
