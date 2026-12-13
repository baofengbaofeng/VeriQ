"""Bound decompression and XML parsing for imported requirement documents."""

from collections.abc import Callable
from xml.etree import ElementTree
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

# The hardened parser does not ship type stubs for this interface.
from defusedxml.ElementTree import DefusedXMLParser  # type: ignore[import-untyped]

from srv.core.problem import Problem

MAX_PART_BYTES = 2 * 1024 * 1024


class NoExtractedText(Problem):
    """A structurally readable source contained no text in the supported visible elements."""

    def __init__(self) -> None:
        super().__init__(422, "REQUIREMENT_SOURCE_INVALID", "Source contains no extractable text")


def archive_parts(
    archive: ZipFile, limit: Callable[[], Problem], invalid: Callable[[], Problem]
) -> dict[str, ZipInfo]:
    """Check entry count, expanded size and name uniqueness before opening document parts."""
    entries = archive.infolist()
    if (
        len(entries) > 256
        or any(entry.file_size > MAX_PART_BYTES for entry in entries)
        or sum(entry.file_size for entry in entries) > 8 * 1024 * 1024
    ):
        raise limit()
    parts = {entry.filename: entry for entry in entries}
    if len(parts) != len(entries):
        raise invalid()
    for entry in entries:
        name = entry.orig_filename
        if (
            any(char in name for char in ("\x00", "\\", ":"))
            or {"", ".", ".."}.intersection(name.removesuffix("/").split("/"))
            or entry.flag_bits & 1
            or entry.compress_type not in {ZIP_STORED, ZIP_DEFLATED}
        ):
            raise invalid()
    return parts


class BoundedXmlTree(ElementTree.TreeBuilder):
    """Apply each format's depth and element budgets while rejecting document types."""

    def __init__(
        self,
        depth: int,
        limit: Callable[[], Problem],
        invalid: Callable[[], Problem],
        *,
        max_elements: int | None = None,
    ) -> None:
        super().__init__()
        self._max_depth = depth
        self._limit = limit
        self._invalid = invalid
        self._max_elements = max_elements
        self._depth = 0
        self._elements = 0

    def start(self, tag: str, attrs: dict[str, str]) -> ElementTree.Element:
        self._depth += 1
        self._elements += 1
        if self._depth > self._max_depth or (
            self._max_elements is not None and self._elements > self._max_elements
        ):
            raise self._limit()
        return super().start(tag, attrs)

    def end(self, tag: str) -> ElementTree.Element:
        self._depth -= 1
        return super().end(tag)

    def doctype(self, name: str, pubid: str | None, system: str | None) -> None:
        """Reject document type declarations using the importing format's error."""
        raise self._invalid()


def safe_xml(raw: bytes | str, target: BoundedXmlTree) -> ElementTree.Element:
    """Parse an untrusted package part without DTDs, entities or external references."""
    parser = DefusedXMLParser(
        target=target, forbid_dtd=True, forbid_entities=True, forbid_external=True
    )
    parser.feed(raw)
    root = parser.close()
    if not isinstance(root, ElementTree.Element):
        raise ValueError("Expected an XML root element")
    return root
