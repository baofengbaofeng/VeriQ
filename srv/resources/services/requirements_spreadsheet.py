"""Extract bounded, source-addressed values from a requirements workbook."""

from __future__ import annotations

from io import BytesIO
import json
from pathlib import PurePosixPath
import re
from urllib.parse import urlsplit
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile
from zlib import error as ZipDataError

from srv.core.problem import Problem

EXCEL_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
_SHEET_NS = {
    "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "http://purl.oclc.org/ooxml/spreadsheetml/main",
}
_DOCUMENT_NS = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
)
_PACKAGE_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_WORKBOOK = "xl/workbook.xml"
_MAX_PARTS = 256
_MAX_PART_BYTES = 2 * 1024 * 1024
_MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
_CELL = re.compile(r"[A-Z]{1,3}[1-9][0-9]{0,6}\Z")
type Rows = list[dict[str, str]]


def _invalid() -> Problem:
    return Problem(422, "REQUIREMENT_SOURCE_INVALID", "The spreadsheet structure is invalid")


def _limit() -> Problem:
    return Problem(
        413, "REQUIREMENT_SOURCE_LIMIT", "Spreadsheet content exceeds the requirement import limits"
    )


def _xml(archive: ZipFile, part: str) -> ElementTree.Element:
    raw = archive.read(part).decode("utf-8-sig")
    if "<!DOCTYPE" in raw or "<!ENTITY" in raw:
        raise _invalid()
    return ElementTree.fromstring(raw)


def _part_path(target: str, mode: str) -> str:
    url = urlsplit(target)
    if (
        mode != "Internal"
        or url.scheme
        or url.netloc
        or url.query
        or url.fragment
        or "\\" in target
        or ".." in url.path.split("/")
        or not url.path.strip("/")
    ):
        raise _invalid()
    workbook_dir = PurePosixPath(_WORKBOOK).parent
    return str(
        PurePosixPath(url.path.lstrip("/")) if url.path.startswith("/") else workbook_dir / url.path
    )


def _relationships(archive: ZipFile) -> tuple[dict[str, str], str | None]:
    root = _xml(archive, "xl/_rels/workbook.xml.rels")
    sheets: dict[str, str] = {}
    strings = None
    for rel in root.findall(f"{{{_PACKAGE_NS}}}Relationship"):
        kind = rel.get("Type", "")
        if kind in {f"{ns}/worksheet" for ns in _DOCUMENT_NS}:
            rel_id = rel.attrib["Id"]
            if rel_id in sheets:
                raise _invalid()
            sheets[rel_id] = _part_path(rel.attrib["Target"], rel.get("TargetMode", "Internal"))
        elif kind in {f"{ns}/sharedStrings" for ns in _DOCUMENT_NS}:
            if strings is not None:
                raise _invalid()
            strings = _part_path(rel.attrib["Target"], rel.get("TargetMode", "Internal"))
    return sheets, strings


def _rich_text(element: ElementTree.Element, ns: str) -> str:
    return "".join(
        node.text or "" for path in ("s:t", "s:r/s:t") for node in element.iterfind(path, {"s": ns})
    )


def _cell_value(cell: ElementTree.Element, ns: str, strings: list[str]) -> str:
    namespace = {"s": ns}
    kind = cell.get("t", "n")
    value = cell.findtext("s:v", default="", namespaces=namespace)
    if kind == "inlineStr":
        inline = cell.find("s:is", namespace)
        return _rich_text(inline, ns) if inline is not None else ""
    if kind == "s" and value:
        index = int(value)
        if not 0 <= index < len(strings):
            raise _invalid()
        return strings[index]
    if kind == "b" and value in ("0", "1"):
        return "FALSE" if value == "0" else "TRUE"
    if kind == "e":
        return "[Spreadsheet cell error]"
    if not value and cell.find("s:f", namespace) is not None:
        return "[Formula result unavailable]"
    return value


def _worksheet(
    archive: ZipFile, path: str, ns: str, strings: list[str], budget: int
) -> tuple[Rows, int]:
    root = _xml(archive, path)
    if root.tag != f"{{{ns}}}worksheet":
        raise _invalid()
    namespace = {"s": ns}
    rows: Rows = []
    for row in root.iterfind("s:sheetData/s:row", namespace):
        cells: dict[str, str] = {}
        for cell in row.iterfind("s:c", namespace):
            value = _cell_value(cell, ns, strings)
            if value.strip():
                ref = cell.get("r", "")
                if not _CELL.fullmatch(ref) or ref in cells:
                    raise _invalid()
                budget -= len(ref) + len(value.encode("utf-8"))
                if budget < 0:
                    raise _limit()
                cells[ref] = value
        if cells:
            rows.append(cells)
    return rows, budget


def _workbook(archive: ZipFile, budget: int) -> list[dict[str, str | Rows]]:
    entries = archive.infolist()
    if (
        len(entries) > _MAX_PARTS
        or any(entry.file_size > _MAX_PART_BYTES for entry in entries)
        or sum(entry.file_size for entry in entries) > _MAX_ARCHIVE_BYTES
    ):
        raise _limit()
    if len({entry.filename for entry in entries}) != len(entries):
        raise _invalid()
    root = _xml(archive, _WORKBOOK)
    ns, local = root.tag.removeprefix("{").split("}", maxsplit=1)
    if local != "workbook" or ns not in _SHEET_NS:
        raise _invalid()
    sheets, strings_part = _relationships(archive)
    strings = (
        [_rich_text(text, ns) for text in _xml(archive, strings_part).iterfind(f"{{{ns}}}si")]
        if strings_part
        else []
    )
    result: list[dict[str, str | Rows]] = []
    for sheet in root.iterfind("s:sheets/s:sheet", {"s": ns}):
        if sheet.get("state", "visible") != "visible":
            continue
        part_id = next(
            (sheet.get(f"{{{uri}}}id") for uri in _DOCUMENT_NS if f"{{{uri}}}id" in sheet.attrib),
            None,
        )
        if part_id is None:
            raise _invalid()
        if part_id in sheets:
            rows, budget = _worksheet(archive, sheets[part_id], ns, strings, budget)
            if rows:
                result.append({"sheet": sheet.attrib["name"], "rows": rows})
    if not result:
        raise _invalid()
    return result


def extract_spreadsheet(data: bytes, max_text_bytes: int) -> str:
    """Represent visible worksheet cells with coordinates, using cached values for formulas.

    Never resolve anything outside the archive or evaluate spreadsheet expressions.
    """
    try:
        with ZipFile(BytesIO(data)) as archive:
            content = json.dumps(
                _workbook(archive, max_text_bytes), ensure_ascii=False, separators=(",", ":")
            )
    except (
        BadZipFile,
        ZipDataError,
        ElementTree.ParseError,
        KeyError,
        ValueError,
        EOFError,
        RuntimeError,
    ):
        raise _invalid() from None
    if len(content.encode("utf-8")) > max_text_bytes:
        raise _limit()
    return content
