"""Use an independent MySQL session to verify Django initialization, recovery after a commit-boundary interruption.

Rejection of structures of unknown origin.
"""

from hashlib import sha256

from django.db import connections
from django.db.backends.utils import CursorWrapper
from django.db.migrations.recorder import MigrationRecorder
import pytest

from srv.core.contracts import canonical_bytes
from srv.migrations import bootstrap
from srv.migrations.attachment_originals import (
    AGENT_ATTACHMENTS,
    ORIGINALS_HEAD,
    ORIGINALS_NAME,
    ORIGINALS_PENDING,
    REQUIREMENT_ATTACHMENTS,
)
from srv.migrations.assertion_resource_kind import ASSERTION_KIND_HEAD, ASSERTION_KIND_NAME
from srv.migrations.evidence_connections import (
    EVIDENCE_CONNECTIONS_HEAD,
    EVIDENCE_CONNECTIONS_NAME,
    EVIDENCE_CONNECTIONS_PENDING,
    WORKSPACE_EVIDENCE_CONNECTIONS,
)
from srv.migrations.mysql_initial import (
    APP_LABEL,
    INITIAL_NAME,
    INITIALIZING,
    initial_table_statements,
)
from srv.migrations.quality_evidence import (
    QUALITY_EVIDENCE_HEAD,
    QUALITY_EVIDENCE_NAME,
    QUALITY_EVIDENCE_PENDING,
    RUN_SYSTEM_LOGS,
    WORKSPACE_EVIDENCE_SOURCES,
)
from srv.migrations.release_manifest import ADDITIONS, RELEASE_HISTORY
from srv.migrations.database_evidence import (
    ALTER_CONNECTION_KIND,
    DATABASE_EVIDENCE,
    DATABASE_EVIDENCE_HEAD,
    DATABASE_EVIDENCE_NAME,
    DATABASE_EVIDENCE_PENDING,
)
from srv.migrations.provider_output_limit import PROVIDER_OUTPUT_NAME
from srv.migrations.defect_attachments import (
    DEFECT_ATTACHMENTS,
    DEFECT_ATTACHMENTS_HEAD,
    DEFECT_ATTACHMENTS_NAME,
    DEFECT_ATTACHMENTS_PENDING,
)
from srv.migrations.requirement_batch_originals import BATCH_NAME
from srv.migrations.requirement_documents import REQUIREMENTS_NAME, REQUIREMENTS_TABLE
from srv.migrations.user_preferences import (
    PREFERENCES,
    PREFERENCES_NAME,
    PREFERENCES_HEAD,
    PREFERENCES_PENDING,
)
from srv.migrations.requirement_parsing import PARSING, PARSING_HEAD, PARSING_NAME, PARSING_PENDING
from srv.migrations.requirement_revision_title import (
    ADD_TITLE,
    TITLE_HEAD,
    TITLE_NAME,
    TITLE_PENDING,
)
from srv.migrations.run_log_polls import (
    RUN_LOG_POLLS,
    RUN_LOG_POLLS_HEAD,
    RUN_LOG_POLLS_NAME,
    RUN_LOG_POLLS_PENDING,
)
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.migrate import (
    _advance_addition,
    _migrate_initial,
    _migration_lock_name,
    migrate,
)
from srv.persistence.schema_integrity import (
    audited_rows,
    inspect_schema_integrity,
    installed_heads,
    packaged_heads,
    recorder_rows,
)


async def test_provider_output_upgrade_is_atomic_and_preserves_saved_settings(
    migration_settings, monkeypatch
):
    """Upgrade enabled and disabled providers while leaving deleted records and provider revisions intact."""
    alias = orm_alias(migration_settings)

    def saved_providers() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            lock = _migration_lock_name(cursor.fetchone()[0])
            cursor.execute("SELECT GET_LOCK(%s, 2)", (lock,))
            assert cursor.fetchone() == (1,)
            try:
                _migrate_initial(connection)
                provider_index = RELEASE_HISTORY.index((APP_LABEL, PROVIDER_OUTPUT_NAME))
                for _ in RELEASE_HISTORY[1:provider_index]:
                    assert _advance_addition(connection)
                    assert _advance_addition(connection)
                assert recorder_rows(cursor) == RELEASE_HISTORY[:provider_index]
            finally:
                cursor.execute("SELECT RELEASE_LOCK(%s)", (lock,))
                assert cursor.fetchone() == (1,)
            cursor.execute(
                "INSERT INTO veriq_workspaces (business_id, `key`) VALUES ('example','example')"
            )
            cursor.executemany(
                "INSERT INTO veriq_ai_providers (business_id,workspace_id,revision,config,enabled,deleted,ciphertext) "
                "VALUES (%s,'example',7,JSON_OBJECT('maxOutputTokens',%s,'monthlyBudgetUsd',20),%s,%s,X'01')",
                [("active", 1024, 1, 0), ("disabled", 8192, 0, 0), ("deleted", 512, 0, 1)],
            )

    def read_providers():
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "SELECT business_id, revision, config->>'$.maxOutputTokens', config->>'$.monthlyBudgetUsd', "
                "enabled, deleted, ciphertext, updated_at FROM veriq_ai_providers ORDER BY business_id"
            )
            return cursor.fetchall()

    await run_orm_connection(alias, saved_providers)
    before = await run_orm_connection(alias, read_providers)
    execute = CursorWrapper.execute

    def interrupt_data_write(cursor, sql, params=None):
        result = execute(cursor, sql, params)
        if sql.startswith("UPDATE veriq_ai_providers SET config=JSON_SET"):
            raise RuntimeError("simulated provider limit migration interruption")
        return result

    with monkeypatch.context() as patch:
        patch.setattr(CursorWrapper, "execute", interrupt_data_write)
        with pytest.raises(RuntimeError, match="simulated provider limit migration interruption"):
            await migrate(migration_settings)
    assert await run_orm_connection(alias, read_providers) == before
    await migrate(migration_settings)
    await migrate(migration_settings)
    assert await run_orm_connection(alias, read_providers) == tuple(
        (name, rev, "128000" if not deleted else tokens, budget, enabled, deleted, key, updated)
        for name, rev, tokens, budget, enabled, deleted, key, updated in before
    )
    assert (
        await run_orm_connection(alias, lambda: installed_heads(connections[alias]))
        == packaged_heads()
    )


@pytest.mark.parametrize("checkpoint", ["table", "trigger", "seeds", "recorded"])
async def test_interrupted_django_initialization_resumes(
    migration_settings, monkeypatch, checkpoint
):
    """Simulate four boundaries: tables and triggers implicitly committed, seed transaction rolled back.

    The Django head committed; another real connection observes recovery.
    """
    alias = orm_alias(migration_settings)
    execute = CursorWrapper.execute
    seed = bootstrap._seed
    record_applied = MigrationRecorder.record_applied
    first_table = next(iter(initial_table_statements()))

    def interrupt_ddl(cursor, sql, params=None):
        result = execute(cursor, sql, params)
        if (checkpoint == "table" and sql.startswith(f"CREATE TABLE `{first_table}`")) or (
            checkpoint == "trigger" and sql.startswith("CREATE TRIGGER ")
        ):
            raise RuntimeError("simulated install interruption")
        return result

    def interrupt_seed(cursor):
        seed(cursor)
        raise RuntimeError("simulated install interruption")

    def interrupt_recorded(recorder, app, name):
        record_applied(recorder, app, name)
        if (app, name) == (APP_LABEL, INITIAL_NAME):
            raise RuntimeError("simulated install interruption")

    with monkeypatch.context() as patch:
        if checkpoint in {"table", "trigger"}:
            patch.setattr(CursorWrapper, "execute", interrupt_ddl)
        elif checkpoint == "seeds":
            patch.setattr(bootstrap, "_seed", interrupt_seed)
        else:
            patch.setattr(MigrationRecorder, "record_applied", interrupt_recorded)
        with pytest.raises(RuntimeError, match="simulated install interruption"):
            await migrate(migration_settings)

    def verify_pending() -> None:
        connection = connections[alias]
        assert not installed_heads(connection)
        with connection.cursor() as cursor:
            cursor.execute("SELECT name FROM django_migrations ORDER BY name")
            expected = (
                ((INITIAL_NAME,), (INITIALIZING,))
                if checkpoint == "recorded"
                else ((INITIALIZING,),)
            )
            assert cursor.fetchall() == expected
            if checkpoint == "seeds":
                cursor.execute("SELECT id FROM veriq_installation")
                assert cursor.fetchall() == ()

    await run_orm_connection(alias, verify_pending)
    await migrate(migration_settings)

    def verify_complete() -> None:
        connection = connections[alias]
        assert installed_heads(connection) == packaged_heads()
        assert not inspect_schema_integrity(connection)
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT id, singleton_key, initialized, created_by FROM veriq_installation"
            )
            assert cursor.fetchone() == (10000, 1, 0, "SYSTEM:DJANGO")
            cursor.execute("SELECT id, version_num, created_by FROM veriq_schema_version")
            assert cursor.fetchone() == (10000, packaged_heads()[0], "SYSTEM:DJANGO")

    await run_orm_connection(alias, verify_complete)


@pytest.mark.parametrize("checkpoint", ["ddl", "recorder"])
async def test_requirement_upgrade_resumes_and_preserves_existing_workspace(
    migration_settings, monkeypatch, checkpoint
):
    """Retry additive DDL and recorder interruptions while preserving preexisting workspace rows."""
    alias = orm_alias(migration_settings)

    def previous_release() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            lock = _migration_lock_name(cursor.fetchone()[0])
            cursor.execute("SELECT GET_LOCK(%s, 2)", (lock,))
            assert cursor.fetchone() == (1,)
            try:
                _migrate_initial(connection)
            finally:
                cursor.execute("SELECT RELEASE_LOCK(%s)", (lock,))
                assert cursor.fetchone() == (1,)
            cursor.execute(
                "INSERT INTO veriq_workspaces (id, business_id, `key`) VALUES (18000, 'workspace', 'example')"
            )
            cursor.execute("ALTER TABLE veriq_workspaces AUTO_INCREMENT=19000")

    await run_orm_connection(alias, previous_release)
    real_execute = CursorWrapper.execute
    real_record = MigrationRecorder.record_applied

    def interrupt_ddl(cursor, sql, params=None):
        result = real_execute(cursor, sql, params)
        if sql.startswith(f"CREATE TABLE `{REQUIREMENTS_TABLE}`"):
            raise RuntimeError("simulated requirement upgrade interruption")
        return result

    def interrupt_recorder(recorder, app, name):
        real_record(recorder, app, name)
        if (app, name) == (APP_LABEL, REQUIREMENTS_NAME):
            raise RuntimeError("simulated requirement upgrade interruption")

    with monkeypatch.context() as patch:
        if checkpoint == "ddl":
            patch.setattr(CursorWrapper, "execute", interrupt_ddl)
        else:
            patch.setattr(MigrationRecorder, "record_applied", interrupt_recorder)
        with pytest.raises(RuntimeError, match="simulated requirement upgrade interruption"):
            await migrate(migration_settings)

    await migrate(migration_settings)

    def verify() -> None:
        connection = connections[alias]
        assert installed_heads(connection) == packaged_heads()
        assert not inspect_schema_integrity(connection)
        with connection.cursor() as cursor:
            cursor.execute("SELECT id, business_id, `key` FROM veriq_workspaces")
            assert cursor.fetchall() == ((18000, "workspace", "example"),)
            cursor.execute(
                "SELECT auto_increment FROM information_schema.tables WHERE table_schema=DATABASE() "
                "AND table_name IN ('veriq_workspaces', 'veriq_requirement_documents') ORDER BY table_name"
            )
            assert cursor.fetchall() == ((10000,), (19000,))

    await run_orm_connection(alias, verify)


@pytest.mark.parametrize(
    "release,checkpoint",
    [
        *(
            ("quality", stage)
            for stage in ("pending", "sources", "logs", "audit", "recorded", "cleanup")
        ),
        *(
            ("connections", stage)
            for stage in ("pending", "connections", "audit", "recorded", "cleanup")
        ),
        *(("preferences", stage) for stage in ("pending", "table", "audit", "recorded", "cleanup")),
        *(("parsing", stage) for stage in ("pending", "table", "audit", "recorded", "cleanup")),
        *(("title", stage) for stage in ("pending", "column", "audit", "recorded", "cleanup")),
        *(
            ("originals", stage)
            for stage in (
                "pending",
                "defect_alter",
                "agent",
                "requirement",
                "audit",
                "recorded",
                "cleanup",
            )
        ),
        *(
            ("database", stage)
            for stage in ("pending", "alter", "database", "audit", "recorded", "cleanup")
        ),
        *(("polls", stage) for stage in ("pending", "polls", "audit", "recorded", "cleanup")),
        *(
            ("attachments", stage)
            for stage in ("pending", "attachments", "audit", "recorded", "cleanup")
        ),
    ],
)
async def test_quality_evidence_upgrade_resumes_and_preserves_previous_release(
    migration_settings, monkeypatch, release, checkpoint
):
    """Resume each interrupted evidence migration boundary on an independent maintenance connection."""
    alias = orm_alias(migration_settings)
    name, head, pending = {
        "quality": (QUALITY_EVIDENCE_NAME, QUALITY_EVIDENCE_HEAD, QUALITY_EVIDENCE_PENDING),
        "connections": (
            EVIDENCE_CONNECTIONS_NAME,
            EVIDENCE_CONNECTIONS_HEAD,
            EVIDENCE_CONNECTIONS_PENDING,
        ),
        "title": (TITLE_NAME, TITLE_HEAD, TITLE_PENDING),
        "preferences": (PREFERENCES_NAME, PREFERENCES_HEAD, PREFERENCES_PENDING),
        "parsing": (PARSING_NAME, PARSING_HEAD, PARSING_PENDING),
        "originals": (ORIGINALS_NAME, ORIGINALS_HEAD, ORIGINALS_PENDING),
        "database": (DATABASE_EVIDENCE_NAME, DATABASE_EVIDENCE_HEAD, DATABASE_EVIDENCE_PENDING),
        "polls": (RUN_LOG_POLLS_NAME, RUN_LOG_POLLS_HEAD, RUN_LOG_POLLS_PENDING),
        "attachments": (
            DEFECT_ATTACHMENTS_NAME,
            DEFECT_ATTACHMENTS_HEAD,
            DEFECT_ATTACHMENTS_PENDING,
        ),
    }[release]
    release_index = RELEASE_HISTORY.index((APP_LABEL, name))
    previous_tables = sum(len(addition.tables) for addition in ADDITIONS[: release_index - 1])

    def previous_release() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            lock = _migration_lock_name(cursor.fetchone()[0])
            cursor.execute("SELECT GET_LOCK(%s, 2)", (lock,))
            assert cursor.fetchone() == (1,)
            try:
                _migrate_initial(connection)
                for _ in RELEASE_HISTORY[1:release_index]:
                    assert _advance_addition(connection)
                    assert _advance_addition(connection)
                assert recorder_rows(cursor) == RELEASE_HISTORY[:release_index]
            finally:
                cursor.execute("SELECT RELEASE_LOCK(%s)", (lock,))
                assert cursor.fetchone() == (1,)
            cursor.execute(
                "INSERT INTO veriq_workspaces (business_id, `key`) VALUES ('workspace','workspace')"
            )
            cursor.execute(
                "INSERT INTO veriq_users (business_id,email) VALUES ('tester','tester@example.invalid')"
            )
            cursor.execute(
                "INSERT INTO veriq_manual_executions "
                "(id,business_id,workspace_id,assignee_id,title,steps_json,state,revision,request_hash) "
                "VALUES (18000,'legacy','workspace','tester','Prior assignment',JSON_ARRAY(),'PENDING',1,'intent'),"
                "(18999,'removed','workspace','tester','Removed assignment',JSON_ARRAY(),'PENDING',1,'other')"
            )
            cursor.execute("DELETE FROM veriq_manual_executions WHERE business_id='removed'")
            if release in {"title", "parsing"}:
                cursor.execute(
                    "INSERT INTO veriq_requirement_documents "
                    "(id,business_id,workspace_id,`key`,revision,source_name,"
                    "source_format,content_hash,source_fragments) "
                    "VALUES (18400,'doc','workspace','legacy',1,"
                    "'original.md','MARKDOWN',SHA2('source',256),JSON_ARRAY())"
                )
            if release == "originals":
                cursor.execute(
                    "INSERT INTO veriq_test_defects "
                    "(id,business_id,workspace_id,manual_execution_id,title,description,"
                    "issue_key,state,revision,request_hash) "
                    "VALUES (18001,'legacy-defect','workspace','legacy','Prior defect','','','OPEN',1,'intent')"
                )
                cursor.execute(
                    "INSERT INTO veriq_defect_attachments "
                    "(id,business_id,defect_id,name,size_bytes,payload,updated_by) "
                    "VALUES (18002,'legacy-original',18001,'old.bin',4,%s,'SYSTEM:ORIGINAL')",
                    [b"old\0"],
                )
                cursor.execute("ALTER TABLE veriq_defect_attachments AUTO_INCREMENT=29000")
            if checkpoint == "audit":
                cursor.execute("ALTER TABLE veriq_manual_executions AUTO_INCREMENT=19000")
            issues = inspect_schema_integrity(
                connection,
                release_prefix=previous_tables,
                batch_installed=(APP_LABEL, BATCH_NAME) in RELEASE_HISTORY[:release_index],
                title_installed=(APP_LABEL, TITLE_NAME) in RELEASE_HISTORY[:release_index],
            )
            assert not issues, issues

    await run_orm_connection(alias, previous_release)
    execute = CursorWrapper.execute
    record_applied = MigrationRecorder.record_applied
    record_unapplied = MigrationRecorder.record_unapplied

    def interrupt_ddl_or_audit(cursor, sql, params=None):
        result = execute(cursor, sql, params)
        if (
            (
                checkpoint == "sources"
                and sql.startswith(f"CREATE TABLE `{WORKSPACE_EVIDENCE_SOURCES}`")
            )
            or (checkpoint == "logs" and sql.startswith(f"CREATE TABLE `{RUN_SYSTEM_LOGS}`"))
            or (
                checkpoint == "connections"
                and sql.startswith(f"CREATE TABLE `{WORKSPACE_EVIDENCE_CONNECTIONS}`")
            )
            or (checkpoint == "agent" and sql.startswith(f"CREATE TABLE `{AGENT_ATTACHMENTS}`"))
            or (
                checkpoint == "requirement"
                and sql.startswith(f"CREATE TABLE `{REQUIREMENT_ATTACHMENTS}`")
            )
            or (
                checkpoint == "defect_alter"
                and sql.startswith(f"ALTER TABLE `{DEFECT_ATTACHMENTS}`")
            )
            or (
                checkpoint == "table"
                and sql.startswith(
                    f"CREATE TABLE `{PREFERENCES if release == 'preferences' else PARSING}`"
                )
            )
            or (checkpoint == "column" and sql == ADD_TITLE)
            or (checkpoint == "alter" and sql == ALTER_CONNECTION_KIND)
            or (checkpoint == "database" and sql.startswith(f"CREATE TABLE `{DATABASE_EVIDENCE}`"))
            or (checkpoint == "polls" and sql.startswith(f"CREATE TABLE `{RUN_LOG_POLLS}`"))
            or (
                checkpoint == "attachments"
                and sql.startswith(f"CREATE TABLE `{DEFECT_ATTACHMENTS}`")
            )
            or (checkpoint == "audit" and params and params[0] == head)
        ):
            raise RuntimeError("simulated quality evidence interruption")
        return result

    def interrupt_recorder(recorder, app, migration_name):
        record_applied(recorder, app, migration_name)
        if app == APP_LABEL and (
            (checkpoint == "pending" and migration_name == pending)
            or (checkpoint == "recorded" and migration_name == name)
        ):
            raise RuntimeError("simulated quality evidence interruption")

    def interrupt_cleanup(recorder, app, name):
        record_unapplied(recorder, app, name)
        if (app, name) == (APP_LABEL, pending):
            raise RuntimeError("simulated quality evidence interruption")

    with monkeypatch.context() as patch:
        if checkpoint == "cleanup":
            patch.setattr(MigrationRecorder, "record_unapplied", interrupt_cleanup)
        elif checkpoint in {"pending", "recorded"}:
            patch.setattr(MigrationRecorder, "record_applied", interrupt_recorder)
        else:
            patch.setattr(CursorWrapper, "execute", interrupt_ddl_or_audit)
        with pytest.raises(RuntimeError, match="simulated quality evidence interruption"):
            await migrate(migration_settings)

    await migrate(migration_settings)

    def verify() -> None:
        connection = connections[alias]
        assert installed_heads(connection) == packaged_heads()
        assert not inspect_schema_integrity(connection)
        with connection.cursor() as cursor:
            assert recorder_rows(cursor) == RELEASE_HISTORY
            assert audited_rows(cursor) == ((packaged_heads()[0], 0),)
            if release == "parsing":
                cursor.execute("SELECT COUNT(*) FROM veriq_requirement_parsing")
                assert cursor.fetchone() == (0,)
            if release in {"title", "parsing"}:
                cursor.execute("SELECT id,source_name,title FROM veriq_requirement_documents")
                assert cursor.fetchall() == ((18400, "original.md", ""),)
            if release == "originals":
                cursor.execute(
                    "SELECT (SELECT COUNT(*) FROM information_schema.tables "
                    "WHERE table_schema=DATABASE() AND table_name<>'django_migrations'), "
                    "(SELECT COUNT(*) FROM information_schema.referential_constraints "
                    "WHERE constraint_schema=DATABASE()), "
                    "(SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema=DATABASE())"
                )
                assert cursor.fetchone() == (99, 161, 104)
                cursor.execute(
                    "SELECT id,business_id,defect_id,name,payload,sha256,storage_backend,bucket,object_key,updated_by "
                    "FROM veriq_defect_attachments"
                )
                assert cursor.fetchall() == (
                    (
                        18002,
                        "legacy-original",
                        18001,
                        "old.bin",
                        b"old\0",
                        sha256(b"old\0").hexdigest(),
                        "DB",
                        "",
                        "",
                        "SYSTEM:ORIGINAL",
                    ),
                )
            cursor.execute("SELECT id,business_id,title FROM veriq_manual_executions")
            assert cursor.fetchall() == ((18000, "legacy", "Prior assignment"),)
            cursor.execute("SET SESSION information_schema_stats_expiry=0")
            cursor.execute(
                "SELECT table_name,auto_increment FROM information_schema.tables WHERE table_schema=DATABASE() "
                "AND table_name IN ('veriq_manual_executions',%s,%s,%s,%s,%s,%s)",
                [
                    WORKSPACE_EVIDENCE_SOURCES,
                    RUN_SYSTEM_LOGS,
                    WORKSPACE_EVIDENCE_CONNECTIONS,
                    RUN_LOG_POLLS,
                    DEFECT_ATTACHMENTS,
                    DATABASE_EVIDENCE,
                ],
            )
            assert dict(cursor.fetchall()) == {
                "veriq_manual_executions": 19000,
                WORKSPACE_EVIDENCE_SOURCES: 10000,
                RUN_SYSTEM_LOGS: 10000,
                WORKSPACE_EVIDENCE_CONNECTIONS: 10000,
                RUN_LOG_POLLS: 10000,
                DEFECT_ATTACHMENTS: 29000 if release == "originals" else 10000,
                DATABASE_EVIDENCE: 10000,
            }

    await run_orm_connection(alias, verify)


async def test_assertion_kind_upgrade_rolls_back_and_preserves_history(
    migration_settings, monkeypatch
):
    alias = orm_alias(migration_settings)
    old = {"kind": "ASSERTION_TEMPLATE", "document": {"label": "ASSERTION_TEMPLATE"}}
    new = {**old, "kind": "ASSERTION"}

    def prepare() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            lock = _migration_lock_name(cursor.fetchone()[0])
            cursor.execute("SELECT GET_LOCK(%s, 2)", (lock,))
            assert cursor.fetchone() == (1,)
            try:
                _migrate_initial(connection)
                assertion_index = RELEASE_HISTORY.index((APP_LABEL, ASSERTION_KIND_NAME))
                for _ in RELEASE_HISTORY[1:assertion_index]:
                    assert _advance_addition(connection)
                    assert _advance_addition(connection)
            finally:
                cursor.execute("SELECT RELEASE_LOCK(%s)", (lock,))
                assert cursor.fetchone() == (1,)
            cursor.execute(
                "INSERT INTO veriq_workspaces (business_id, `key`) VALUES ('workspace','workspace')"
            )
            cursor.execute(
                "INSERT INTO veriq_users (business_id,email) VALUES ('tester','tester@example.invalid')"
            )
            cursor.execute(
                "INSERT INTO veriq_resources (id,business_id,workspace_id,kind,`key`,name,status) "
                "VALUES (10201,'assertion','workspace','ASSERTION_TEMPLATE','assertion','Assertion','ACTIVE')"
            )
            document = canonical_bytes(old)
            cursor.execute(
                "INSERT INTO veriq_resource_drafts "
                "(id,resource_id,workspace_id,revision,document_json,last_editor_user_id) "
                "VALUES (10202,'assertion','workspace',7,%s,'tester')",
                (document.decode(),),
            )
            cursor.execute(
                "INSERT INTO veriq_resource_versions "
                "(id,business_id,resource_id,workspace_id,kind,version_no,draft_revision,"
                "document_json,sha256,source_hash,receipt_id,published_by) "
                "VALUES (10203,'version','assertion','workspace','ASSERTION_TEMPLATE',3,6,"
                "%s,%s,'frozen','receipt','tester')",
                (document.decode(), sha256(document).hexdigest()),
            )

    def verify(document, head):
        with connections[alias].cursor() as cursor:
            assert audited_rows(cursor) == ((head, 0),)
            cursor.execute("SELECT id,business_id,kind FROM veriq_resources")
            assert cursor.fetchall() == ((10201, "assertion", document["kind"]),)
            cursor.execute(
                "SELECT id,revision,document_json=CAST(%s AS JSON) FROM veriq_resource_drafts",
                (canonical_bytes(document).decode(),),
            )
            assert cursor.fetchall() == ((10202, 7, 1),)
            cursor.execute(
                "SELECT id,business_id,kind,version_no,draft_revision,sha256,source_hash,receipt_id,"
                "document_json=CAST(%s AS JSON) FROM veriq_resource_versions",
                (canonical_bytes(document).decode(),),
            )
            assert cursor.fetchall() == (
                (
                    10203,
                    "version",
                    document["kind"],
                    3,
                    6,
                    sha256(canonical_bytes(document)).hexdigest(),
                    "frozen",
                    "receipt",
                    1,
                ),
            )

    await run_orm_connection(alias, prepare)
    execute = CursorWrapper.execute

    def interrupt(cursor, sql, params=None):
        result = execute(cursor, sql, params)
        if params and params[0] == ASSERTION_KIND_HEAD:
            raise RuntimeError("simulated assertion data interruption")
        return result

    with monkeypatch.context() as patch:
        patch.setattr(CursorWrapper, "execute", interrupt)
        with pytest.raises(RuntimeError, match="simulated assertion data interruption"):
            await migrate(migration_settings)
    await run_orm_connection(alias, lambda: verify(old, EVIDENCE_CONNECTIONS_HEAD))
    await migrate(migration_settings)
    await migrate(migration_settings)
    await run_orm_connection(alias, lambda: verify(new, packaged_heads()[0]))


async def test_exact_existing_table_without_initialization_marker_is_rejected(migration_settings):
    """Even if an existing table exactly matches the release definition.

    Only an interrupted table whose ownership is proven by a persisted initialization marker may enter resumption.
    """
    alias = orm_alias(migration_settings)
    table = next(iter(initial_table_statements().values()))

    def place_table() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute("SET FOREIGN_KEY_CHECKS=0")
            try:
                cursor.execute(table)
            finally:
                cursor.execute("SET FOREIGN_KEY_CHECKS=1")

    await run_orm_connection(alias, place_table)
    with pytest.raises(RuntimeError, match="MIGRATION_UNMARKED_SCHEMA"):
        await migrate(migration_settings)

    def verify() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute("SHOW TABLES")
            assert len(cursor.fetchall()) == 1

    await run_orm_connection(alias, verify)


async def test_mutated_current_table_is_rejected_even_when_already_applied(migrated_settings):
    """Change a frozen comment in this actual test database.

    Verifying that a valid migration record cannot mask real physical-structure drift.
    """
    alias = orm_alias(migrated_settings)

    def alter() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("ALTER TABLE veriq_workspaces COMMENT='Unexpected ownership'")
        assert any(
            issue.table == "veriq_workspaces" and issue.column == "physical_definition"
            for issue in inspect_schema_integrity(connection)
        )
        assert installed_heads(connection) == packaged_heads()

    await run_orm_connection(alias, alter)
    with pytest.raises(RuntimeError, match="MIGRATION_SCHEMA_DRIFT"):
        await migrate(migrated_settings)


async def test_runtime_bootstrap_requires_matching_migration_records(
    migration_settings, monkeypatch
):
    """An empty, partial or inconsistent database never receives a setup secret or an implicit migration."""
    from srv.config.installation import provision_setup_secret
    from srv.operations.models import InstallationRow

    alias = orm_alias(migration_settings)
    calls = []

    def secret():
        calls.append(True)
        return "synthetic-setup-secret"

    async def refused():
        with pytest.raises(ValueError, match="requires the current migrated database"):
            await provision_setup_secret(migration_settings, secret, require_migrated=True)
        assert not calls

    await refused()

    def interrupt_after_initial(_connection):
        raise RuntimeError("interrupted before additive migration")

    with monkeypatch.context() as patch:
        patch.setattr("srv.persistence.migrate._advance_addition", interrupt_after_initial)
        with pytest.raises(RuntimeError, match="interrupted before additive migration"):
            await migrate(migration_settings)
    await refused()
    await migrate(migration_settings)

    def change_head():
        with connections[alias].cursor() as cursor:
            cursor.execute("UPDATE veriq_schema_version SET deleted=1")

    await run_orm_connection(alias, change_head)
    await refused()

    def restore_head():
        with connections[alias].cursor() as cursor:
            cursor.execute("UPDATE veriq_schema_version SET deleted=0")

    await run_orm_connection(alias, restore_head)
    assert await provision_setup_secret(migration_settings, secret, require_migrated=True)
    assert calls == [True]
    await run_orm_connection(
        alias, lambda: InstallationRow.objects.using(alias).update(initialized=True)
    )
    assert not await provision_setup_secret(migration_settings, secret, require_migrated=True)
    assert calls == [True]
