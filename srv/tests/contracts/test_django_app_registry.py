"""Verify model ownership and published physical-table mappings when production Django starts."""

import re

from django.apps import apps

from srv.config.asgi import setup_django
from srv.migrations.mysql_initial import APP_LABEL, initial_table_statements


def test_production_django_registers_domain_models():
    setup_django()
    domains = {
        "veriq_accounts": ("EmployeeRow", "veriq_users"),
        "veriq_workspaces": ("WorkspaceRow", "veriq_workspaces"),
        "veriq_resources": ("ResourceRow", "veriq_resources"),
        "veriq_execution": ("RunRow", "veriq_runs"),
        "veriq_devices": ("RuntimeRow", "veriq_runtimes"),
        "veriq_bundles": ("BundleRow", "veriq_bundles"),
        "veriq_reports": ("ArtifactRow", "veriq_artifacts"),
        "veriq_agent": ("AgentSessionRow", "veriq_agent_sessions"),
        "veriq_mcp_api": ("McpReviewRow", "veriq_mcp_operations"),
        "veriq_ai": ("AiProviderRow", "veriq_ai_providers"),
        "veriq_credentials": ("CredentialVersionRow", "veriq_secret_versions"),
        "veriq_table_queries": ("TableQueryContextRow", "veriq_table_queries"),
        "veriq_notifications": ("NotificationRow", "veriq_notifications"),
        "veriq_operations": ("InstallationRow", "veriq_installation"),
    }
    assert set(apps.app_configs) == set(domains) | {APP_LABEL, "quality"}
    assert apps.get_app_config(APP_LABEL).name == "srv.migrations"
    assert apps.get_app_config("veriq_table_queries").name == "srv.table_queries"
    for label, (name, table) in domains.items():
        model = apps.get_model(label, name)
        assert model._meta.db_table == table
        assert not model._meta.managed

    assert apps.get_app_config("quality").name == "srv.quality"
    quality_tables = {
        "EvidenceConnectionRow": "veriq_workspace_evidence_connections",
        "RunSystemLogRow": "veriq_run_system_logs",
        "ManualExecutionRow": "veriq_manual_executions",
        "ManualStepResultRow": "veriq_manual_step_results",
        "TestDefectRow": "veriq_test_defects",
        "RunLogPollRow": "veriq_run_log_polls",
    }
    for name, table in quality_tables.items():
        assert apps.get_model("quality", name)._meta.db_table == table

    assert all(not model._meta.managed for model in apps.get_models())


def test_django_retention_maps_the_registered_artifact_reference_columns():
    """Lifecycle reclamation must not miss references or JSON roots because a domain ORM maps only some columns."""
    setup_django()
    from srv.reports.services.cache_retention_orm import (
        REFERENCE_COLUMNS,
        _reference_tables,
    )

    columns = {}
    for model, hashes, documents in _reference_tables():
        field_names = {field.attname: field.column for field in model._meta.local_concrete_fields}
        columns.setdefault(model._meta.db_table, set()).update(
            {*hashes, *(field_names[field] for field in documents)}
        )
    physical = {
        name: dict(re.findall(r"(?m)^  `([a-z_0-9]+)` ([a-z]+)", statement))
        for name, statement in initial_table_statements().items()
    }
    expected = {
        name: {
            column
            for column, data_type in fields.items()
            if data_type == "json" or column in REFERENCE_COLUMNS | {"sha256"}
        }
        for name, fields in physical.items()
        if "workspace_id" in fields and name != "veriq_artifacts"
    }
    assert not {
        table: missing
        for table, fields in expected.items()
        if (missing := fields - columns.get(table, set()))
    }
