"""Read only embedded images referenced by visible Office content or XMind topics."""

from __future__ import annotations

import base64
from collections.abc import Iterator
from io import BytesIO
import json
from pathlib import PurePosixPath
import posixpath
from typing import Any
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile
from zlib import error as ZipError

from srv.agent.services.agent_attachments import read_attachments
from srv.ai.providers import ModelImage
from srv.core.problem import Problem
from srv.resources.services.requirement_archives import BoundedXmlTree, archive_parts, safe_xml

_MAX_IMAGES = 8
_REL_NS = {
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
}
_PACKAGE_REL = "{http://schemas.openxmlformats.org/package/2006/relationships}Relationship"


def _invalid() -> Problem:
    return Problem(422, "REQUIREMENT_IMAGE_INVALID", "An embedded image reference is invalid")


def _limit() -> Problem:
    return Problem(413, "REQUIREMENT_IMAGE_LIMIT", "Embedded images exceed processing limits")


def _xml(archive: ZipFile, part: str) -> ET.Element:
    return safe_xml(archive.read(part), BoundedXmlTree(128, _limit, _invalid, max_elements=50_000))


def _visible_nodes(elem: ET.Element) -> Iterator[ET.Element]:
    tag = elem.tag.rsplit("}", 1)[-1]
    if tag in {"del", "moveFrom", "instrText"} or elem.get("state") in {"hidden", "veryHidden"}:
        return
    if tag == "r" and any(
        prop.tag.rsplit("}", 1)[-1] == "vanish"
        for props in elem
        if props.tag.rsplit("}", 1)[-1] == "rPr"
        for prop in props
    ):
        return
    yield elem
    for child in elem:
        yield from _visible_nodes(child)


def _related(archive: ZipFile, part: str, kind: str, attribute: str) -> list[tuple[str, str]]:
    root = _xml(archive, part)
    relation_part = str(PurePosixPath(part).parent / "_rels" / (PurePosixPath(part).name + ".rels"))
    if relation_part not in archive.namelist():
        return []
    links = {}
    for rel in _xml(archive, relation_part).findall(_PACKAGE_REL):
        if rel.get("Type") not in {f"{ns}/{kind}" for ns in _REL_NS}:
            continue
        if rel.get("TargetMode", "Internal") != "Internal":
            continue
        target = rel.attrib["Target"]
        url = urlsplit(target)
        if any((url.scheme, url.netloc, url.query, url.fragment, "\\" in target)):
            raise _invalid()
        path = posixpath.normpath(posixpath.join(posixpath.dirname(part), target)).lstrip("/")
        if path.startswith("../") or path not in archive.namelist():
            raise _invalid()
        links[rel.attrib["Id"]] = path
    results = []
    for elem in _visible_nodes(root):
        for ns in _REL_NS:
            key = elem.get(f"{{{ns}}}{attribute}")
            if key in links:
                results.append((elem.get("name", ""), links[key]))
    return results


def _office_images(archive: ZipFile, kind: str) -> list[tuple[str, str]]:
    if kind == "DOCX":
        return [
            (name, name) for _, name in _related(archive, "word/document.xml", "image", "embed")
        ]
    targets = []
    for sheet_name, sheet in _related(archive, "xl/workbook.xml", "worksheet", "id"):
        for _, drawing in _related(archive, sheet, "drawing", "id"):
            for _, image in _related(archive, drawing, "image", "embed"):
                targets.append((f"{sheet_name} / {image}", image))
    return targets


def _xmind_images(archive: ZipFile) -> list[tuple[str, str]]:
    targets = []

    def visit(topic: dict[str, Any], path: str) -> None:
        path = f"{path} / {topic.get('title') or 'Untitled topic'}"
        src = (topic.get("image") or {}).get("src", "")
        if isinstance(src, str) and src.startswith("xap:resources/"):
            targets.append((path + " / " + src[4:], src[4:]))
        for branch in ("attached", "detached", "summary", "callout"):
            for child in topic.get("children", {}).get(branch, ()):
                visit(child, path)

    if "content.json" in archive.namelist():
        for sheet in json.loads(archive.read("content.json")):
            visit(sheet["rootTopic"], sheet.get("title", ""))
    else:
        root = _xml(archive, "content.xml")
        for elem in root.iter("{http://www.w3.org/1999/xhtml}img"):
            src = elem.get("{urn:xmind:xmap:xmlns:image:1.0}src") or elem.get("src", "")
            if src and src.startswith("xap:resources/"):
                targets.append((src[4:], src[4:]))
    return targets


def document_images(kind: str, raw: bytes) -> dict[str, ModelImage]:
    """Read validated image containers at their referenced internal package locations."""
    if kind == "MARKDOWN":
        return {}
    images: dict[str, ModelImage] = {}
    try:
        with ZipFile(BytesIO(raw)) as archive:
            archive_parts(archive, _limit, _invalid)
            targets = _xmind_images(archive) if kind == "XMIND" else _office_images(archive, kind)
            for locator, part in targets:
                if locator in images:
                    continue
                if len(images) >= _MAX_IMAGES:
                    raise _limit()
                suffix = PurePosixPath(part).suffix.lower()
                media = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg"}.get(
                    suffix
                )
                if not media:
                    raise Problem(
                        422, "REQUIREMENT_IMAGE_UNSUPPORTED", "Unsupported embedded image"
                    )
                files = read_attachments(
                    [
                        {
                            "name": PurePosixPath(part).name,
                            "mediaType": media,
                            "dataBase64": base64.b64encode(archive.read(part)).decode(),
                        }
                    ]
                )
                images[locator] = files.images[0]
    except (
        KeyError,
        ValueError,
        TypeError,
        AttributeError,
        ET.ParseError,
        BadZipFile,
        ZipError,
        EOFError,
    ) as exc:
        raise _invalid() from exc
    return images
