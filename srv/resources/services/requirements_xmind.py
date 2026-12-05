"""Extract source-addressable topic text from a bounded XMind archive."""

from io import BytesIO
import json
import re
from typing import Any, Iterator, Never
from xml.etree import ElementTree
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile
from zlib import error as ZipDataError

from srv.core.problem import Problem

_MAX_UPLOAD_BYTES = 2 * 1024 * 1024
_MAX_PARTS = 256
_MAX_PART_BYTES = 2 * 1024 * 1024
_MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
_MAX_DEPTH = 192
_XML_NS = {"x": "urn:xmind:xmap:xmlns:content:2.0"}
_BRANCHES = ("attached", "detached", "summary", "callout")
_INVALID_TEXT = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]")


def _invalid() -> Problem:
    return Problem(422, "REQUIREMENT_SOURCE_INVALID", "The XMind document structure is invalid")


def _limit() -> Problem:
    return Problem(
        413, "REQUIREMENT_SOURCE_LIMIT", "XMind content exceeds the requirement import limits"
    )


def _object(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise _invalid()
    return value


def _array(value: Any) -> list[Any]:
    if not isinstance(value, list):
        raise _invalid()
    return value


def _text(value: Any) -> str:
    if not isinstance(value, str) or _INVALID_TEXT.search(value):
        raise _invalid()
    return value


def _title(node: dict[str, Any]) -> str:
    return " ".join(_text(node.get("title", "")).split())


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise _invalid()
    return result


def _reject_constant(_value: str) -> Never:
    raise _invalid()


def _check_json_depth(value: Any, depth: int = 0) -> None:
    if depth > _MAX_DEPTH:
        raise _limit()
    if isinstance(value, dict):
        for child in value.values():
            _check_json_depth(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            _check_json_depth(child, depth + 1)


class _BoundedXmlTree(ElementTree.TreeBuilder):
    depth = 0

    def start(self, tag: str, attrs: dict[str, str]) -> ElementTree.Element:
        self.depth += 1
        if self.depth > _MAX_DEPTH:
            raise _limit()
        return super().start(tag, attrs)

    def end(self, tag: str) -> ElementTree.Element:
        self.depth -= 1
        return super().end(tag)

    def doctype(self, _name: str, _public_id: str | None, _system_id: str | None) -> Never:
        raise _invalid()


def _xml_topic(topic: ElementTree.Element) -> dict[str, Any]:
    children: dict[str, list[dict[str, Any]]] = {}
    for branch in topic.iterfind("x:children/x:topics", _XML_NS):
        kind = branch.get("type", "attached")
        if kind in _BRANCHES:
            children.setdefault(kind, []).extend(
                _xml_topic(child) for child in branch.iterfind("x:topic", _XML_NS)
            )
    return {
        "id": topic.get("id", ""),
        "title": topic.findtext("x:title", "", _XML_NS),
        "notes": {"plain": {"content": topic.findtext("x:notes/x:plain", "", _XML_NS)}},
        "children": children,
    }


def _xml_sheets(content: str) -> Iterator[dict[str, Any]]:
    parser = ElementTree.XMLParser(target=_BoundedXmlTree())
    root = ElementTree.fromstring(content, parser=parser)
    if root.tag != f"{{{_XML_NS['x']}}}xmap-content":
        raise _invalid()
    for sheet in root.iterfind("x:sheet", _XML_NS):
        topics = sheet.findall("x:topic", _XML_NS)
        if len(topics) != 1:
            raise _invalid()
        yield {
            "title": sheet.findtext("x:title", "", _XML_NS),
            "rootTopic": _xml_topic(topics[0]),
            "relationships": [
                {
                    "title": relation.findtext("x:title", "", _XML_NS),
                    "end1Id": relation.get("end1", ""),
                    "end2Id": relation.get("end2", ""),
                }
                for relation in sheet.iterfind("x:relationships/x:relationship", _XML_NS)
            ],
        }


def _sheets(archive: ZipFile) -> Iterator[dict[str, Any]]:
    entries = archive.infolist()
    if (
        len(entries) > _MAX_PARTS
        or any(entry.file_size > _MAX_PART_BYTES for entry in entries)
        or sum(entry.file_size for entry in entries) > _MAX_ARCHIVE_BYTES
    ):
        raise _limit()
    parts = {entry.filename: entry for entry in entries}
    if len(parts) != len(entries):
        raise _invalid()
    name = "content.json" if "content.json" in parts else "content.xml"
    part = parts.get(name)
    if part is None or part.compress_type not in (ZIP_STORED, ZIP_DEFLATED):
        raise _invalid()
    content = archive.read(part).decode("utf-8-sig")
    if name == "content.xml":
        yield from _xml_sheets(content)
        return
    sheets = json.loads(content, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
    _check_json_depth(sheets)
    for sheet in _array(sheets):
        yield _object(sheet)


def _topic_lines(topic: dict[str, Any], parent: str, paths: dict[str, str]) -> Iterator[str]:
    path = f"{parent} / {_title(topic) or 'Untitled topic'}"
    identifier = _text(topic.get("id", ""))
    if identifier:
        if identifier in paths:
            raise _invalid()
        paths[identifier] = path
    yield path
    notes = _object(topic.get("notes", {}))
    plain = _object(notes.get("plain", {}))
    for note in _text(plain.get("content", "")).splitlines():
        if note.strip():
            yield f"{path} [note] {note.strip()}"
    children = _object(topic.get("children", {}))
    for branch in _BRANCHES:
        for child in _array(children.get(branch, [])):
            yield from _topic_lines(_object(child), path, paths)


def _sheet_lines(sheet: dict[str, Any]) -> Iterator[str]:
    paths: dict[str, str] = {}
    yield from _topic_lines(
        _object(sheet.get("rootTopic")), _title(sheet) or "Untitled sheet", paths
    )
    for value in _array(sheet.get("relationships", [])):
        relation = _object(value)
        start = paths.get(_text(relation.get("end1Id", "")))
        end = paths.get(_text(relation.get("end2Id", "")))
        if start is not None and end is not None:
            title = _title(relation)
            label = f"relationship: {title}" if title else "relationship"
            yield f"{start} [{label}] {end}"


def extract_xmind(raw: bytes, max_text_bytes: int) -> list[dict[str, str | int]]:
    """Return numbered topic paths, plain notes, and relationships found in each sheet."""
    if len(raw) > _MAX_UPLOAD_BYTES:
        raise _limit()
    lines: list[dict[str, str | int]] = []
    budget = max_text_bytes - 1  # Closing bracket of the compact JSON array.
    try:
        with ZipFile(BytesIO(raw)) as archive:
            for sheet in _sheets(archive):
                for text in _sheet_lines(sheet):
                    line: dict[str, str | int] = {"line": len(lines) + 1, "text": text}
                    encoded = json.dumps(line, ensure_ascii=False, separators=(",", ":"))
                    budget -= len(encoded.encode("utf-8")) + 1  # Opening bracket or comma.
                    if budget < 0:
                        raise _limit()
                    lines.append(line)
    except RecursionError:
        raise _limit() from None
    except (BadZipFile, ZipDataError, ElementTree.ParseError, ValueError, EOFError, RuntimeError):
        raise _invalid() from None
    if not lines:
        raise _invalid()
    return lines
