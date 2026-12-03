"""Freeze MySQL columns and Django models to preserve the distinction among absence, empty bytes, and zero.

To preserve physical targets of optional relations.
"""

import re

from srv.agent.models import FormReceiptRow
from srv.devices.models import RuntimeBindingRow
from srv.migrations.mysql_initial import initial_inventory, initial_table_statements
from srv.reports.models import ArtifactRow


def test_optional_storage_has_no_nullable_non_document_columns():
    """Scan every release table statement for nullable non-document columns.

    Text and document columns may express absence, while other project columns use non-null values
    and presence flags.
    """
    for table, statement in initial_table_statements().items():
        if table == "django_migrations":
            continue
        for name, data_type, definition in re.findall(
            r"(?m)^  `([a-z_0-9]+)` ([a-z]+)([^\n]*)", statement
        ):
            assert "NOT NULL" in definition or data_type in {
                "text",
                "mediumtext",
                "longtext",
                "json",
            }, (table, name)


def test_absence_is_distinct_from_empty_bytes_and_zero():
    """The same empty content can distinguish stored empty bytes, no inline content.

    A valid zero revision through presence flags.
    """
    present = ArtifactRow(content=b"", has_content=True)
    absent = ArtifactRow(content=b"", has_content=False)
    assert (
        present.content == absent.content
        and present.has_content
        and not absent.has_content
    )
    zero = FormReceiptRow(revision=0, has_revision=True)
    assert zero.revision == 0 and zero.has_revision


def test_runtime_and_plan_keys_reference_real_typed_relations():
    """Check the actual foreign-key targets of frozen witness tables.

    Also check the unique column order of plan sequence numbers.
    """
    tables = initial_table_statements()
    witnesses = initial_inventory()["witnesses"]
    assert "veriq_runtime_user_owners" in witnesses
    owners = tables["veriq_runtime_user_owners"]
    assert set(re.findall(r"REFERENCES `([^\x60]+)`", owners)) == {
        "veriq_runtimes",
        "veriq_users",
    }
    assert "(`plan_id`,`plan_sequence`)" in tables["veriq_run_plans"]


def test_artifact_absence_has_explicit_physical_defaults():
    """The physical defaults for inline content and presence flags always allow an empty-artifact placeholder record."""
    statement = initial_table_statements()["veriq_artifacts"]
    assert "`has_content` tinyint(1) NOT NULL DEFAULT '0'" in statement
    assert "`content` longblob NOT NULL DEFAULT (X'')" in statement


def test_missing_runtime_binding_activity_denies_dispatch_by_default():
    """The physical binding defaults to inactive.

    The Django projection reads it as a boolean column rather than inferring that the device is automatically approved
    for dispatch.
    """
    statement = initial_table_statements()["veriq_runtime_bindings"]
    assert "`active` tinyint(1) NOT NULL DEFAULT '0'" in statement
    assert (
        RuntimeBindingRow._meta.get_field("active").get_internal_type()
        == "BooleanField"
    )
