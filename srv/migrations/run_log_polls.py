"""Install the per-run scheduling and fencing state for automatic log collection."""

from pathlib import Path
from typing import TYPE_CHECKING

from srv.migrations.assertion_resource_kind import ASSERTION_KIND_HEAD
from srv.migrations.mysql_initial import APP_LABEL, AUDITED_TABLE, SCHEMA_ACTOR
from srv.persistence.schema_inspection import read_signatures

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor

RUN_LOG_POLLS_NAME = "0007_run_log_polls"
RUN_LOG_POLLS_HEAD = f"{APP_LABEL}.{RUN_LOG_POLLS_NAME}"
RUN_LOG_POLLS_PENDING = "initializing_0007"
RUN_LOG_POLLS = "veriq_run_log_polls"
RUN_LOG_POLLS_SIGNATURES = {
    RUN_LOG_POLLS: "cef0cf6b78b8855ddb2612d538962338dd13058bf2adfbe3b7915adbb699b5a2"
}


def run_log_poll_statements() -> dict[str, str]:
    """Load the frozen DDL for the Run log polling and fencing table."""
    return {
        RUN_LOG_POLLS: Path(__file__)
        .with_name("mysql_run_log_polls.sql")
        .read_text(encoding="utf-8")
    }


def install_run_log_polls(_apps: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """Resume committed DDL and verify its physical definition before advancing the audit head."""
    with schema_editor.connection.cursor() as cursor:
        if RUN_LOG_POLLS not in read_signatures(cursor):
            cursor.execute(run_log_poll_statements()[RUN_LOG_POLLS])
        if read_signatures(cursor).get(RUN_LOG_POLLS) != RUN_LOG_POLLS_SIGNATURES[RUN_LOG_POLLS]:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
        cursor.execute(
            f"UPDATE `{AUDITED_TABLE}` SET version_num=%s, updated_by=%s WHERE version_num=%s AND deleted=0",
            (RUN_LOG_POLLS_HEAD, SCHEMA_ACTOR, ASSERTION_KIND_HEAD),
        )
