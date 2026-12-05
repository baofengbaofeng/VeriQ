"""Extract bounded, source-addressed paragraphs and tables from a Word document."""

from collections.abc import Iterator
from io import BytesIO
from xml.etree import ElementTree
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile
from zlib import error as ZipDataError

from srv.core.problem import Problem

DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_DOCUMENT = "word/document.xml"
_WORD_NAMESPACES = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
}
_ALTERNATE_CONTENT = "{http://schemas.openxmlformats.org/markup-compatibility/2006}AlternateContent"
_WRAPPERS = {
    "bdo",
    "customXml",
    "dir",
    "fldSimple",
    "hyperlink",
    "ins",
    "moveTo",
    "r",
    "sdt",
    "sdtContent",
    "smartTag",
}
_EMBEDDED = {"altChunk", "drawing", "object", "pict"}
_REVIEW = "[Embedded Word content requires review]"
_MAX_UPLOAD_BYTES = 2 * 1024 * 1024
_MAX_PARTS = 256
_MAX_PART_BYTES = 2 * 1024 * 1024
_MAX_EXPANDED_BYTES = 8 * 1024 * 1024
_MAX_XML_DEPTH = 64
_MAX_XML_ELEMENTS = 50_000


def _invalid() -> Problem:
    return Problem(422, "REQUIREMENT_SOURCE_INVALID", "The Word document structure is invalid")


def _limit() -> Problem:
    return Problem(
        413, "REQUIREMENT_SOURCE_LIMIT", "Word content exceeds the requirement import limits"
    )


class _BoundedXML(ElementTree.TreeBuilder):
    def __init__(self) -> None:
        super().__init__()
        self.depth = 0
        self.elements = 0

    def start(self, tag: str, attrs: dict[str, str]) -> ElementTree.Element:
        self.depth += 1
        self.elements += 1
        if self.depth > _MAX_XML_DEPTH or self.elements > _MAX_XML_ELEMENTS:
            raise _limit()
        return super().start(tag, attrs)

    def end(self, tag: str) -> ElementTree.Element:
        self.depth -= 1
        return super().end(tag)

    def doctype(self, name: str, pubid: str | None, system: str | None) -> None:
        raise _invalid()


def _read_document(raw: bytes) -> ElementTree.Element:
    if len(raw) > _MAX_UPLOAD_BYTES:
        raise _limit()
    with ZipFile(BytesIO(raw)) as archive:
        entries = archive.infolist()
        if (
            len(entries) > _MAX_PARTS
            or any(entry.file_size > _MAX_PART_BYTES for entry in entries)
            or sum(entry.file_size for entry in entries) > _MAX_EXPANDED_BYTES
        ):
            raise _limit()
        if len({entry.filename for entry in entries}) != len(entries):
            raise _invalid()
        for entry in entries:
            name = entry.orig_filename
            if (
                "\x00" in name
                or "\\" in name
                or ":" in name
                or {"", ".", ".."}.intersection(name.removesuffix("/").split("/"))
                or entry.flag_bits & 1
                or entry.compress_type not in {ZIP_STORED, ZIP_DEFLATED}
            ):
                raise _invalid()

        # Open only the body part and cap decompression even if the ZIP size metadata is wrong.
        with archive.open(_DOCUMENT) as part:
            xml = part.read(_MAX_PART_BYTES + 1)
    return ElementTree.fromstring(xml, parser=ElementTree.XMLParser(target=_BoundedXML()))


class _WordBody:
    def __init__(self, namespace: str) -> None:
        self.prefix = f"{{{namespace}}}"
        self.namespaces = {"w": namespace}
        self.table = 0

    def blocks(self, parent: ElementTree.Element) -> Iterator[str]:
        for node in self._children(parent):
            kind = node.tag.removeprefix(self.prefix)
            if kind == "p":
                yield self._paragraph(node)
            elif kind == "tbl":
                yield from self._table_rows(node)
            elif kind in _EMBEDDED or node.tag == _ALTERNATE_CONTENT:
                yield _REVIEW

    def _children(self, parent: ElementTree.Element) -> Iterator[ElementTree.Element]:
        for node in parent:
            if node.tag.startswith(self.prefix) and node.tag.removeprefix(self.prefix) in _WRAPPERS:
                yield from self._children(node)
            elif node.tag.startswith(self.prefix) or node.tag == _ALTERNATE_CONTENT:
                yield node

    def _paragraph(self, paragraph: ElementTree.Element) -> str:
        parts = []
        for node in self._children(paragraph):
            kind = node.tag.removeprefix(self.prefix)
            if kind == "t":
                parts.append(node.text or "")
            elif kind in {"br", "cr"}:
                parts.append("\n")
            elif kind == "tab":
                parts.append("\t")
            elif kind in _EMBEDDED or node.tag == _ALTERNATE_CONTENT:
                parts.append(_REVIEW)
        return "".join(parts)

    def _grid_value(self, parent: ElementTree.Element, path: str, default: int) -> int:
        node = parent.find(path, self.namespaces)
        if node is None:
            return default
        value = int(node.attrib[self.prefix + "val"])
        if not default <= value <= _MAX_XML_ELEMENTS:
            raise _invalid()
        return value

    def _table_rows(self, table: ElementTree.Element) -> Iterator[str]:
        self.table += 1
        number = self.table
        rows = (node for node in self._children(table) if node.tag == self.prefix + "tr")
        for row_number, row in enumerate(rows, 1):
            column = 1 + self._grid_value(row, "w:trPr/w:gridBefore", 0)
            cells = []
            for cell in self._children(row):
                if cell.tag != self.prefix + "tc":
                    continue
                content = "\n".join(self.blocks(cell))
                if content.strip():
                    cells.append(f"[Cell {column}] {content}")
                column += self._grid_value(cell, "w:tcPr/w:gridSpan", 1)
            yield f"[Table {number}, row {row_number}] " + " | ".join(cells) if cells else ""


def extract_docx(raw: bytes, max_text_bytes: int) -> list[dict[str, str | int]]:
    """Return numbered main-body paragraphs and table rows within the UTF-8 text budget."""
    try:
        root = _read_document(raw)
        namespace, separator, name = root.tag.removeprefix("{").partition("}")
        if not separator or name != "document" or namespace not in _WORD_NAMESPACES:
            raise _invalid()
        bodies = root.findall(f"{{{namespace}}}body")
        if len(bodies) != 1:
            raise _invalid()

        lines: list[dict[str, str | int]] = []
        for line, text in enumerate(_WordBody(namespace).blocks(bodies[0]), 1):
            if not text.strip():
                continue
            max_text_bytes -= len(text.encode("utf-8"))
            if max_text_bytes < 0:
                raise _limit()
            lines.append({"line": line, "text": text})
    except (
        BadZipFile,
        ZipDataError,
        ElementTree.ParseError,
        LookupError,
        ValueError,
        EOFError,
        RuntimeError,
    ):
        raise _invalid() from None
    if not lines:
        raise _invalid()
    return lines
