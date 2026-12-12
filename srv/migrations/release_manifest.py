"""Declare the ordered additions after the frozen initial MySQL schema."""

from collections.abc import Mapping
from dataclasses import dataclass

from srv.migrations.assertion_resource_kind import ASSERTION_KIND_NAME, ASSERTION_KIND_PENDING
from srv.migrations.attachment_originals import (
    ORIGINALS_NAME,
    ORIGINALS_PENDING,
    ORIGINALS_SIGNATURES,
)
from srv.migrations.database_evidence import (
    DATABASE_EVIDENCE_NAME,
    DATABASE_EVIDENCE_PENDING,
    DATABASE_EVIDENCE_SIGNATURES,
)
from srv.migrations.defect_attachments import (
    DEFECT_ATTACHMENTS_NAME,
    DEFECT_ATTACHMENTS_PENDING,
    DEFECT_ATTACHMENTS_SIGNATURES,
)

from srv.migrations.evidence_connections import (
    EVIDENCE_CONNECTIONS_NAME,
    EVIDENCE_CONNECTIONS_PENDING,
    EVIDENCE_CONNECTIONS_SIGNATURES,
)
from srv.migrations.manual_test_management import MANUAL_NAME, MANUAL_PENDING, MANUAL_SIGNATURES
from srv.migrations.mysql_initial import APP_LABEL, INITIAL_NAME
from srv.migrations.provider_output_limit import PROVIDER_OUTPUT_NAME, PROVIDER_OUTPUT_PENDING
from srv.migrations.quality_evidence import (
    QUALITY_EVIDENCE_NAME,
    QUALITY_EVIDENCE_PENDING,
    QUALITY_EVIDENCE_SIGNATURES,
)
from srv.migrations.requirement_batch_originals import BATCH_NAME, BATCH_PENDING
from srv.migrations.requirement_documents import (
    REQUIREMENTS_NAME,
    REQUIREMENTS_PENDING,
    REQUIREMENTS_SIGNATURES,
)
from srv.migrations.requirement_parsing import PARSING_NAME, PARSING_PENDING, PARSING_SIGNATURES
from srv.migrations.requirement_revision_title import TITLE_NAME, TITLE_PENDING
from srv.migrations.user_preferences import (
    PREFERENCES_NAME,
    PREFERENCES_PENDING,
    PREFERENCES_SIGNATURES,
)
from srv.migrations.run_log_polls import (
    RUN_LOG_POLLS_NAME,
    RUN_LOG_POLLS_PENDING,
    RUN_LOG_POLLS_SIGNATURES,
)


@dataclass(frozen=True)
class SchemaAddition:
    """An append-only set of ordered, fingerprinted tables owned by a Django migration."""

    name: str
    pending: str
    tables: Mapping[str, str]


ADDITIONS = (
    SchemaAddition(REQUIREMENTS_NAME, REQUIREMENTS_PENDING, REQUIREMENTS_SIGNATURES),
    SchemaAddition(MANUAL_NAME, MANUAL_PENDING, MANUAL_SIGNATURES),
    SchemaAddition(QUALITY_EVIDENCE_NAME, QUALITY_EVIDENCE_PENDING, QUALITY_EVIDENCE_SIGNATURES),
    SchemaAddition(
        EVIDENCE_CONNECTIONS_NAME, EVIDENCE_CONNECTIONS_PENDING, EVIDENCE_CONNECTIONS_SIGNATURES
    ),
    SchemaAddition(ASSERTION_KIND_NAME, ASSERTION_KIND_PENDING, {}),
    SchemaAddition(RUN_LOG_POLLS_NAME, RUN_LOG_POLLS_PENDING, RUN_LOG_POLLS_SIGNATURES),
    SchemaAddition(
        DEFECT_ATTACHMENTS_NAME, DEFECT_ATTACHMENTS_PENDING, DEFECT_ATTACHMENTS_SIGNATURES
    ),
    SchemaAddition(PROVIDER_OUTPUT_NAME, PROVIDER_OUTPUT_PENDING, {}),
    SchemaAddition(DATABASE_EVIDENCE_NAME, DATABASE_EVIDENCE_PENDING, DATABASE_EVIDENCE_SIGNATURES),
    SchemaAddition(ORIGINALS_NAME, ORIGINALS_PENDING, ORIGINALS_SIGNATURES),
    SchemaAddition(BATCH_NAME, BATCH_PENDING, {}),
    SchemaAddition(TITLE_NAME, TITLE_PENDING, {}),
    SchemaAddition(PARSING_NAME, PARSING_PENDING, PARSING_SIGNATURES),
    SchemaAddition(PREFERENCES_NAME, PREFERENCES_PENDING, PREFERENCES_SIGNATURES),
)
ADDITIONAL_TABLES = {
    name: digest for addition in ADDITIONS for name, digest in addition.tables.items()
}
# MySQL 8.4.8 reserializes the ASCII enum CHECK literals when ALTER raises the AUTO_INCREMENT floor.
# These full signatures cover only the three measured 0003 definitions after that restore operation.
# The two 0002 definitions retain their original signatures.
MANUAL_AUTO_INCREMENT_SIGNATURES = {
    "veriq_manual_executions": "6b5bea1cc44ece17b03a98de6342c19431ead089239f006e46b52e9c1d6d0ad2",
    "veriq_manual_step_results": "5bf362037f560677a9992158d8b5c883a353047d497c6632f3ac7316d25b9c43",
    "veriq_test_defects": "7bfd4e5848c8941f518ab6fa5c3df8aa1cd90a6661c64481d5633a1f4a8fd561",
}
RELEASE_HISTORY = (
    (APP_LABEL, INITIAL_NAME),
    *((APP_LABEL, addition.name) for addition in ADDITIONS),
)
RELEASE_HEAD = f"{APP_LABEL}.{ADDITIONS[-1].name}"
