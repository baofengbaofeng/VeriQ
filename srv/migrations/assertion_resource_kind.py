"""Rename assertion catalog records while retaining compiled source and validation receipts."""

import json
from hashlib import sha256
from typing import TYPE_CHECKING

from srv.core.contracts import canonical_bytes
from srv.migrations.evidence_connections import EVIDENCE_CONNECTIONS_HEAD
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

ASSERTION_KIND_NAME = "0006_assertion_resource_kind"
ASSERTION_KIND_HEAD = f"{APP_LABEL}.{ASSERTION_KIND_NAME}"
ASSERTION_KIND_PENDING = "initializing_0006"
_LEGACY = "ASSERTION_TEMPLATE"
_CURRENT = "ASSERTION"


def rename_assertion_resources(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Update the working catalog and its document digests in the migration transaction."""
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(
            "SELECT id, document_json, sha256 FROM veriq_resource_versions WHERE kind=%s ORDER BY id FOR UPDATE",
            (_LEGACY,),
        )
        for row_id, raw_content, digest in cursor.fetchall():
            content = json.loads(raw_content)
            if (
                content.get("kind") != _LEGACY
                or sha256(canonical_bytes(content)).hexdigest() != digest
            ):
                raise RuntimeError("MIGRATION_ASSERTION_VERSION_INCONSISTENT")
            content["kind"] = _CURRENT
            document = canonical_bytes(content)
            cursor.execute(
                "UPDATE veriq_resource_versions SET kind=%s, document_json=%s, sha256=%s, "
                "updated_at=updated_at WHERE id=%s",
                (_CURRENT, document.decode("utf-8"), sha256(document).hexdigest(), row_id),
            )
        cursor.execute(
            "UPDATE veriq_resource_drafts SET document_json=JSON_SET(document_json, '$.kind', %s), "
            "updated_at=updated_at WHERE JSON_UNQUOTE(JSON_EXTRACT(document_json, '$.kind'))=%s",
            (_CURRENT, _LEGACY),
        )
        cursor.execute(
            "UPDATE veriq_resources SET kind=%s, updated_at=updated_at WHERE kind=%s",
            (_CURRENT, _LEGACY),
        )
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (ASSERTION_KIND_HEAD, SCHEMA_ACTOR, EVIDENCE_CONNECTIONS_HEAD),
        )
