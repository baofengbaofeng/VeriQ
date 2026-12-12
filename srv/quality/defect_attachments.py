"""Validate and persist the immutable files supplied with a defect registration."""

from base64 import b64decode
from binascii import Error as Base64Error
from dataclasses import dataclass
from hashlib import sha256
from typing import Any
from unicodedata import category
from uuid import uuid4

from srv.config.settings import Settings
from srv.persistence.attachment_storage import attachment_fields, schedule_publication
from srv.core.problem import Problem
from srv.core.upload_limits import ATTACHMENT_BATCH_COUNT, ATTACHMENT_FILE_BYTES
from srv.quality.models import DefectAttachmentRow, TestDefectRow

_MAX_BASE64 = 4 * ((ATTACHMENT_FILE_BYTES + 2) // 3)


@dataclass(frozen=True)
class DefectAttachment:
    """An independently validated and bounded attachment in the registration intent."""

    name: str
    payload: bytes

    def fingerprint(self) -> dict[str, str]:
        """Bind the name and the actual contents to the ordered registration intent."""
        return {"name": self.name, "sha256": sha256(self.payload).hexdigest()}


def read_attachments(value: object) -> list[DefectAttachment]:
    """Validate attachment fields and the real decoded length for every supported caller."""
    if not isinstance(value, list) or len(value) > ATTACHMENT_BATCH_COUNT:
        raise Problem(422, "DEFECT_ATTACHMENT_LIMIT", "Choose up to ten defect attachments")
    result = []
    for item in value:
        if not isinstance(item, dict) or set(item) != {"name", "dataBase64"}:
            raise Problem(422, "DEFECT_ATTACHMENT_INVALID", "Invalid defect attachment")
        name, encoded = item["name"], item["dataBase64"]
        if (
            not isinstance(name, str)
            or not name.strip()
            or name in {".", ".."}
            or len(name) > 180
            or any(character in "/\\" or category(character) in {"Cc", "Cs"} for character in name)
        ):
            raise Problem(422, "DEFECT_ATTACHMENT_INVALID", "Invalid defect attachment filename")
        if not isinstance(encoded, str) or not 4 <= len(encoded) <= _MAX_BASE64:
            raise Problem(422, "DEFECT_ATTACHMENT_LIMIT", "Each attachment must be at most 10 MiB")
        try:
            payload = b64decode(encoded, validate=True)
        except (Base64Error, ValueError):
            raise Problem(
                422, "DEFECT_ATTACHMENT_INVALID", "Invalid defect attachment bytes"
            ) from None
        if not 1 <= len(payload) <= ATTACHMENT_FILE_BYTES:
            raise Problem(422, "DEFECT_ATTACHMENT_LIMIT", "Each attachment must be at most 10 MiB")
        result.append(DefectAttachment(name, payload))
    return result


def save_attachments(
    alias: str, defect: TestDefectRow, files: list[DefectAttachment], actor: str, settings: Settings
) -> None:
    """Write each payload in the registration transaction without building a combined database packet."""
    for attachment in files:
        identifier = str(uuid4())
        row = DefectAttachmentRow.objects.using(alias).create(
            business_id=identifier,
            defect_id=defect.id,
            name=attachment.name,
            **attachment_fields(
                settings, defect.workspace_id, "defect", identifier, attachment.payload
            ),
            created_by=actor,
            updated_by=actor,
        )
        schedule_publication(alias, settings, row)


def attachment_metadata(alias: str, defect: TestDefectRow) -> list[dict[str, Any]]:
    """Return display metadata in insertion order without reading any attachment bytes."""
    rows = (
        DefectAttachmentRow.objects.using(alias)
        .filter(defect_id=defect.id, deleted=False)
        .order_by("id")
        .values_list("business_id", "name", "size_bytes")
    )
    return [{"id": identifier, "name": name, "sizeBytes": size} for identifier, name, size in rows]


def attachment_row(alias: str, defect: TestDefectRow, identifier: str) -> DefectAttachmentRow:
    """Return bytes only when the attachment belongs to the already authorized defect."""
    row = (
        DefectAttachmentRow.objects.using(alias)
        .filter(defect_id=defect.id, business_id=identifier.lower(), deleted=False)
        .first()
    )
    if row is None:
        raise Problem(404, "DEFECT_ATTACHMENT_NOT_FOUND", "Defect attachment not found")
    return row
