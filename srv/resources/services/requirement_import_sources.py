"""Read bounded source fragments and compute immutable requirement import identities."""

import base64
from collections.abc import Iterator
from dataclasses import dataclass
from hashlib import sha256
import json
from typing import Any
import unicodedata

from srv.core.problem import Problem
from srv.core.upload_limits import ATTACHMENT_FILE_BYTES
from srv.resources.services.requirements_docx import DOCX_MEDIA_TYPE, extract_docx
from srv.resources.services.requirements_spreadsheet import EXCEL_MEDIA_TYPE, extract_spreadsheet
from srv.resources.services.requirements_xmind import extract_xmind

SOURCE_TEXT_LIMIT = 24 * 1024
XMIND_MEDIA_TYPE = "application/x-xmind"


def _invalid_source() -> Problem:
    return Problem(
        422, "REQUIREMENT_SOURCE_INVALID", "Select a valid Markdown, Excel, Word or XMind document"
    )


def extract_upload(upload: dict[str, str]) -> tuple[str, bytes, dict[str, Any]]:
    """Decode and extract one original after its transport schema has been validated."""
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
    if media_type == EXCEL_MEDIA_TYPE and name.lower().endswith(".xlsx"):
        return (
            "XLSX",
            source,
            {"worksheets": json.loads(extract_spreadsheet(source, SOURCE_TEXT_LIMIT))},
        )
    if media_type == DOCX_MEDIA_TYPE and name.lower().endswith(".docx"):
        return "DOCX", source, {"lines": extract_docx(source, SOURCE_TEXT_LIMIT)}
    if media_type == XMIND_MEDIA_TYPE and name.lower().endswith(".xmind"):
        return "XMIND", source, {"lines": extract_xmind(source, SOURCE_TEXT_LIMIT)}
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
        source,
        {
            "lines": [
                {"line": line, "text": value}
                for line, value in enumerate(text.splitlines(), 1)
                if value.strip()
            ]
        },
    )


@dataclass(frozen=True)
class OriginalSource:
    """One validated original and its bounded, source-located fragments."""

    name: str
    format: str
    raw: bytes
    fragments: dict[str, Any]

    def located_text(self) -> Iterator[str]:
        """Serialize located values for the established batch digest and anchors."""
        for line in self.fragments.get("lines", ()):
            yield f"L{line['line']} {line['text']}"
        for sheet in self.fragments.get("worksheets", ()):
            for row in sheet["rows"]:
                for cell, text in row.items():
                    yield f"{sheet['sheet']}!{cell} {text}"


def ordered_source_digest(manifest: list[tuple[str, str, str]]) -> str:
    """Preserve the original byte digest for single files and bind every ordered batch member."""
    if len(manifest) == 1:
        return manifest[0][2]
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode()
    return sha256(b"VeriQ requirement batch\0" + manifest_bytes).hexdigest()


def revision_source(originals: list[OriginalSource]) -> tuple[str, str, dict[str, Any]]:
    """Preserve the published digest and location representation for every import shape."""
    if len(originals) == 1:
        item = originals[0]
        return item.format, sha256(item.raw).hexdigest(), item.fragments

    lines: list[dict[str, Any]] = []
    size = 0
    manifest = []
    for index, item in enumerate(originals, 1):
        manifest.append((item.name, item.format, sha256(item.raw).hexdigest()))
        for source_text in item.located_text():
            text = f"[{index}. {item.name}] {source_text}"
            size += len(text.encode("utf-8"))
            if size > SOURCE_TEXT_LIMIT:
                raise Problem(
                    413,
                    "REQUIREMENT_SOURCE_LIMIT",
                    "Combined requirement text exceeds the import limit",
                )
            lines.append({"line": len(lines) + 1, "text": text})
    return "MARKDOWN", ordered_source_digest(manifest), {"lines": lines}
