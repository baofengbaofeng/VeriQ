"""Raise the configured output limit for providers already present in an installation."""

from typing import TYPE_CHECKING

from srv.migrations.defect_attachments import DEFECT_ATTACHMENTS_HEAD
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

PROVIDER_OUTPUT_NAME = "0009_provider_output_limit"
PROVIDER_OUTPUT_HEAD = f"{APP_LABEL}.{PROVIDER_OUTPUT_NAME}"
PROVIDER_OUTPUT_PENDING = "initializing_0009"
_OUTPUT_TOKENS = 128_000


def raise_provider_output_limit(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Raise the live setting while preserving recorded model calls and their provider revisions."""
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(
            "UPDATE veriq_ai_providers SET config=JSON_SET(config, '$.maxOutputTokens', %s), "
            "updated_at=updated_at WHERE deleted=0",
            (_OUTPUT_TOKENS,),
        )
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (PROVIDER_OUTPUT_HEAD, SCHEMA_ACTOR, DEFECT_ATTACHMENTS_HEAD),
        )
