"""Resolve explicitly selected requirement originals for a private Agent turn."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import PurePath
from typing import Any

from srv.ai.providers import ModelImage
from srv.agent.services.agent_attachments import AgentAttachments, TEXT_ATTACHMENT_LIMIT
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.core.upload_limits import ATTACHMENT_BATCH_COUNT
from srv.persistence.attachment_storage import read_original
from srv.resources.models import RequirementAttachmentRow
from srv.resources.services.requirement_documents import parsed_documents
from srv.resources.services.requirement_parsing_sources import MEDIA_TYPES, extract_original


def selected_ids(request: dict[str, Any]) -> tuple[str, ...]:
    """Validate the dependent revision, ordered unique IDs and combined upload count."""
    ids = request.get("requirementAttachmentIds")
    if ids is None:
        return ()
    if (
        not request.get("requirementDocumentId")
        or not isinstance(ids, list)
        or not all(isinstance(item, str) for item in ids)
        or len(ids) + len(request.get("attachments", [])) > ATTACHMENT_BATCH_COUNT
    ):
        raise Problem(422, "AGENT_ATTACHMENT_INVALID", "Invalid requirement attachment selection")
    ordered = tuple(value.lower() for value in ids)
    if len(set(ordered)) != len(ordered):
        raise Problem(422, "AGENT_ATTACHMENT_INVALID", "Duplicate requirement attachment")
    return ordered


@dataclass(frozen=True)
class RequirementOriginals:
    """A short-lived, authorized snapshot of the exact immutable sources selected by ID."""

    rows: tuple[RequirementAttachmentRow, ...] = field(repr=False)

    @property
    def identity(self) -> tuple[tuple[str, str, str, int], ...]:
        """Include the content hash, original name and position in the send-time fence."""
        return tuple((r.business_id, r.name, r.sha256, r.size_bytes) for r in self.rows)


def selected_originals(
    alias: str, workspace: str, document: str, ids: tuple[str, ...], *, with_payload: bool
) -> RequirementOriginals:
    """Scope every attachment to the current workspace and exact successfully parsed revision."""
    parsed = parsed_documents(alias, workspace).filter(business_id=document.lower())
    rows = RequirementAttachmentRow.objects.using(alias).filter(
        document__in=parsed, business_id__in=ids, deleted=False
    )
    if not with_payload:
        rows = rows.only("business_id", "name", "sha256", "size_bytes")
    by_id = {row.business_id: row for row in rows}
    if len(by_id) != len(ids):
        raise Problem(404, "REQUIREMENT_ORIGINAL_NOT_FOUND", "Selected original is unavailable")
    return RequirementOriginals(tuple(by_id[item] for item in ids))


@dataclass(frozen=True)
class PreparedOriginals:
    """Verified bytes and model-readable evidence, prepared outside the business transaction."""

    identity: tuple[tuple[str, str, str, int], ...]
    files: AgentAttachments = field(repr=False)


def read_selected(settings: Settings, snapshot: RequirementOriginals) -> PreparedOriginals:
    """Read verified original bytes and extract only their source-located visible content."""
    metadata: list[dict[str, str | int]] = []
    materials = []
    originals = []
    images: list[ModelImage] = []
    for row in snapshot.rows:
        raw = read_original(settings, row)
        source = extract_original(row.name, raw)
        mime = MEDIA_TYPES[PurePath(row.name).suffix.lower()]
        metadata.append({"name": row.name, "mediaType": mime, "sizeBytes": row.size_bytes})
        material = {
            "name": row.name,
            "mediaType": mime,
            "requirementAttachmentId": row.business_id,
            "content": "\n".join(f"{loc}: {value}" for loc, value in source.rows),
        }
        if source.images:
            material["imageLocations"] = "\n".join(source.images)
            images.extend(source.images.values())
        materials.append(material)
        originals.append(raw)
    if len(images) > 8:
        raise Problem(413, "AGENT_ATTACHMENT_LIMIT", "Too many embedded requirement images")
    files = AgentAttachments(metadata, materials, tuple(images), tuple(originals), None)
    return PreparedOriginals(snapshot.identity, files)


def include_selected(uploads: AgentAttachments, prepared: PreparedOriginals) -> AgentAttachments:
    """Apportion the existing text budget across all selected materials and label each excerpt."""
    sources = prepared.files
    materials = [dict(item) for item in (*uploads.materials, *sources.materials)]
    texts = [item for item in materials if item.get("content")]
    remaining = TEXT_ATTACHMENT_LIMIT
    # Small documents retain their complete content, then the remainder is shared among large ones.
    texts.sort(key=lambda item: len(item["content"].encode()))
    for index, item in enumerate(texts):
        content = item["content"].encode()
        excerpt = content[: remaining // (len(texts) - index)].decode(errors="ignore")
        if len(excerpt.encode()) < len(content):
            item.update(content=excerpt, contentTruncated="true")
        remaining -= len(excerpt.encode())
    return AgentAttachments(
        [*uploads.metadata, *sources.metadata],
        materials,
        uploads.images + sources.images,
        uploads.originals + sources.originals,
        uploads.fingerprint,
    )
