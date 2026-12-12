"""Verify the Django release migration graph, all unmanaged models, and the frozen MySQL physical definitions.

Preventing assets and runtime projections from diverging.
"""

import re

from django.apps import apps
from django.db import models
from django.db.migrations.loader import MigrationLoader
import pytest

from srv.accounts.models import EmployeeRow
from srv.migrations.attachment_originals import attachment_original_statements
from srv.migrations.requirement_parsing import parsing_statements
from srv.migrations.user_preferences import PREFERENCES_NAME, preference_statements
from srv.migrations.defect_attachments import defect_attachment_statements
from srv.migrations.mysql_initial import (
    APP_LABEL,
    AUDITED_TABLE,
    INITIAL_NAME,
    RECORDER_TABLE,
    initial_inventory,
    initial_table_statements,
    initial_trigger_statements,
)
from srv.migrations.manual_test_management import manual_statements
from srv.migrations.database_evidence import database_evidence_statements
from srv.migrations.quality_evidence import quality_evidence_statements
from srv.migrations.evidence_connections import evidence_connection_statements
from srv.migrations.release_manifest import ADDITIONAL_TABLES, RELEASE_HEAD
from srv.migrations.requirement_documents import requirements_statements
from srv.migrations.run_log_polls import run_log_poll_statements
from srv.persistence.schema_integrity import expected_tables, packaged_heads, witness_tables


@pytest.fixture(scope="module")
def table_statements():
    """Read the frozen MySQL statements used by the production Django initial migration.

    Provide the complete physical table set for structure assertions.
    """
    return {
        **initial_table_statements(),
        **requirements_statements(),
        **manual_statements(),
        **quality_evidence_statements(),
        **evidence_connection_statements(),
        **run_log_poll_statements(),
        **defect_attachment_statements(),
        **database_evidence_statements(),
        **attachment_original_statements(),
        **parsing_statements(),
        **preference_statements(),
    }


def test_migration_graph_and_inventory_match_runtime_models(table_statements):
    """Verify from Django's actual registry the single migration head and all tool assets.

    Also verify the specific physical tables used by runtime unmanaged models.
    """
    graph = MigrationLoader(None).graph
    assert graph.root_nodes(APP_LABEL) == [(APP_LABEL, INITIAL_NAME)]
    assert graph.leaf_nodes(APP_LABEL) == [(APP_LABEL, PREFERENCES_NAME)]
    assert packaged_heads() == (RELEASE_HEAD,)
    inventory = initial_inventory()
    assert (
        set(table_statements)
        == expected_tables()
        == (inventory["tables"].keys() - {RECORDER_TABLE}) | ADDITIONAL_TABLES.keys()
    )
    assert len(table_statements) == 99 and AUDITED_TABLE in table_statements
    assert len(witness_tables()) == 26 and witness_tables() <= table_statements.keys()
    assert len(initial_trigger_statements()) == 104
    assert initial_trigger_statements().keys() == inventory["triggers"].keys()
    registered = [model for model in apps.get_models() if model.__module__.startswith("srv.")]
    assert registered and all(not model._meta.managed for model in registered)
    assert {model._meta.db_table for model in registered} <= expected_tables()


def test_frozen_primary_and_audit_fields_generate_current_table_identity(table_statements):
    """Every application table has an auto-increment physical primary key, the last five audit fields.

    A deletion-domain constraint, and an explicit auto-increment start watermark.
    """
    foreign_keys = []
    for table, statement in table_statements.items():
        identity, *fields = re.findall(r"^  `([a-z_0-9]+)` .*", statement, re.MULTILINE)
        assert identity == "id", table
        assert "`id` bigint NOT NULL AUTO_INCREMENT COMMENT '" in statement, table
        assert "PRIMARY KEY (`id`)" in statement, table
        assert "AUTO_INCREMENT=10000" in statement, table
        assert fields[-5:] == [
            "deleted",
            "created_by",
            "created_at",
            "updated_by",
            "updated_at",
        ], table
        assert "`deleted` tinyint(1) NOT NULL DEFAULT '0'" in statement, table
        assert "CHECK ((`deleted` in (0,1)))" in statement, table
        assert "ON UPDATE CURRENT_TIMESTAMP(6)" in statement, table
        assert all(
            name.startswith("unq_")
            for name in re.findall(r"^  UNIQUE KEY `([^`]+)`", statement, re.MULTILINE)
        )
        assert all(
            name.startswith("idx_")
            for name in re.findall(r"^  KEY `([^`]+)`", statement, re.MULTILINE)
        )
        foreign_keys.extend(re.findall(r"CONSTRAINT `([^`]+)` FOREIGN KEY", statement))
    assert len(set(foreign_keys)) == len(foreign_keys) == 161
    assert all(name.startswith("fk_") for name in foreign_keys)


def test_employee_business_uuid_and_physical_identity_remain_distinct():
    """Employee associations continue to expose a unique business identifier.

    The Django model uses the physical auto-increment primary key to locate existing employee records.
    """
    business_id = EmployeeRow._meta.get_field("business_id")
    assert business_id.unique and not business_id.primary_key
    assert isinstance(EmployeeRow._meta.pk, models.BigAutoField)
    assert EmployeeRow._meta.pk.name == "id"
