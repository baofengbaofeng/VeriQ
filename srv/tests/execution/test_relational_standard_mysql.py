"""Verify application tables' audit-column tail, string widths, first auto-increment value.

Real relational constraints through official MySQL metadata.
"""

import re

import pytest
from django.db import DatabaseError, connections

from srv.migrations.mysql_initial import AUDITED_TABLE, RECORDER_TABLE
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.migrate import migrate
from srv.persistence.schema_integrity import (
    expected_tables,
    inspect_schema_integrity,
    installed_heads,
    packaged_heads,
)

_AUDIT_TAIL = ["deleted", "created_by", "created_at", "updated_by", "updated_at"]
_WIDTHS = {10, 16, 45, 100, 200, 255, 512}


async def test_mysql_head_uses_the_relational_standard(migrated_settings):
    """Verify all natively initialized tables, column comments, native foreign keys, and derived triggers.

    Ensuring the release signature matches the actual in-database definition.
    """
    alias = orm_alias(migrated_settings)

    def verify() -> None:
        connection = connections[alias]
        assert installed_heads(connection) == packaged_heads()
        assert not inspect_schema_integrity(connection, expected_tables())
        with connection.cursor() as cursor:
            cursor.execute("SET SESSION information_schema_stats_expiry=0")
            cursor.execute(
                "SELECT table_name, table_comment, auto_increment FROM information_schema.tables "
                "WHERE table_schema=DATABASE() AND table_type='BASE TABLE'"
            )
            tables = {name: (comment, sequence) for name, comment, sequence in cursor.fetchall()}
            assert tables.keys() == expected_tables() | {RECORDER_TABLE}
            assert len(expected_tables()) == 93
            for name in expected_tables():
                comment, sequence = tables[name]
                assert sequence == (
                    10001 if name in {AUDITED_TABLE, "veriq_installation"} else 10000
                )
                assert comment and comment.isascii(), name
                cursor.execute(
                    "SELECT column_name, column_type, column_comment FROM information_schema.columns "
                    "WHERE table_schema=DATABASE() AND table_name=%s ORDER BY ordinal_position",
                    (name,),
                )
                fields = cursor.fetchall()
                assert fields[0][0] == "id", name
                assert [field[0] for field in fields[-5:]] == _AUDIT_TAIL, name
                for column, dtype, note in fields:
                    assert note and note.isascii(), (name, column)
                    width = re.fullmatch(r"varchar\((\d+)\)", dtype)
                    assert width is None or int(width[1]) in _WIDTHS, (name, column, dtype)
            cursor.execute(
                "SELECT data_type FROM information_schema.columns WHERE table_schema=DATABASE() "
                "AND table_name='veriq_ai_providers' AND column_name='public_base_url'"
            )
            assert cursor.fetchone() == ("text",)
            cursor.execute(
                "SELECT constraint_name FROM information_schema.referential_constraints "
                "WHERE constraint_schema=DATABASE()"
            )
            constraints = cursor.fetchall()
            assert len(constraints) == 153
            assert all(name.startswith("fk_") for (name,) in constraints)
            cursor.execute(
                "SELECT trigger_name FROM information_schema.triggers WHERE trigger_schema=DATABASE()"
            )
            triggers = cursor.fetchall()
            assert len(triggers) == 104
            assert all(not name.startswith("trg_ref_") for (name,) in triggers)

    await run_orm_connection(alias, verify)


async def test_reapplying_current_head_preserves_rows_and_sequence(migrated_settings):
    """Re-run the same release migration against a real installed database, verifying business primary keys.

    Logical deletion, long text, and a higher auto-increment watermark are preserved as-is.
    """
    alias = orm_alias(migrated_settings)
    original = "https://example.test/" + "a" * 1700

    def insert() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "INSERT INTO veriq_workspaces(id,business_id,`key`) VALUES (12,'space','space')"
            )
            cursor.execute(
                "INSERT INTO veriq_ai_providers "
                "(id,business_id,workspace_id,config,deleted,public_base_url,has_public_base_url) "
                "VALUES (19,'provider','space',JSON_OBJECT(),1,%s,1)",
                (original,),
            )
            cursor.execute("ALTER TABLE veriq_ai_providers AUTO_INCREMENT=18000")

    await run_orm_connection(alias, insert)
    await migrate(migrated_settings)

    def verify() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "SELECT id,deleted,public_base_url FROM veriq_ai_providers WHERE business_id='provider'"
            )
            assert cursor.fetchone() == (19, 1, original)
            cursor.execute(
                "INSERT INTO veriq_ai_providers(business_id,workspace_id,config) "
                "VALUES ('replacement','space',JSON_OBJECT())"
            )
            assert cursor.lastrowid == 18000
            cursor.execute(
                "INSERT INTO veriq_users(business_id,email) VALUES ('new-user','new@example.test')"
            )
            assert cursor.lastrowid == 10000

    await run_orm_connection(alias, verify)


async def test_quality_evidence_tables_enforce_workspace_run_and_event_identity(migrated_settings):
    """Verify defaults, source uniqueness and run-scoped deduplication through real MySQL constraints."""
    alias = orm_alias(migrated_settings)

    def verify() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "INSERT INTO veriq_workspaces (business_id, `key`) VALUES ('evidence','evidence'), ('other','other')"
            )
            cursor.execute(
                "INSERT INTO veriq_workspace_evidence_sources (workspace_id) VALUES ('evidence')"
            )
            cursor.execute(
                "SELECT id,revision,source_repository_url,source_repository_ref,knowledge_repository_url,"
                "knowledge_repository_ref,log_source_key,deleted FROM veriq_workspace_evidence_sources"
            )
            assert cursor.fetchone() == (10000, 1, "", "", "", "", "", 0)
            source = "INSERT INTO veriq_workspace_evidence_sources (workspace_id) VALUES (%s)"
            with pytest.raises(DatabaseError) as duplicate:
                cursor.execute(source, ["evidence"])
            assert duplicate.value.args[0] == 1062
            with pytest.raises(DatabaseError) as orphan:
                cursor.execute(source, ["unknown"])
            assert orphan.value.args[0] == 1452
            with pytest.raises(DatabaseError) as invalid_revision:
                cursor.execute("UPDATE veriq_workspace_evidence_sources SET revision=0")
            assert invalid_revision.value.args[0] == 3819

            cursor.execute(
                "INSERT INTO veriq_users (business_id,email) VALUES ('worker','worker@example.invalid')"
            )
            cursor.execute(
                "INSERT INTO veriq_artifacts (workspace_id,sha256) VALUES ('evidence','run-snapshot')"
            )
            cursor.execute(
                "INSERT INTO veriq_runs (business_id,workspace_id,initiator_user_id,snapshot_hash) "
                "VALUES ('run','evidence','worker','run-snapshot')"
            )
            poll = "INSERT INTO veriq_run_log_polls (workspace_id, run_id) VALUES (%s,%s)"
            cursor.execute(poll, ["evidence", "run"])
            assert cursor.lastrowid == 10000
            for values, code in [
                (["evidence", "run"], 1062),
                (["other", "run"], 1452),
                (["evidence", "unknown"], 1452),
            ]:
                with pytest.raises(DatabaseError) as rejected:
                    cursor.execute(poll, values)
                assert rejected.value.args[0] == code
            for invalid in ["has_lease=1", "lease_token='token'", "lease_until=UTC_TIMESTAMP(6)"]:
                with pytest.raises(DatabaseError) as inconsistent:
                    cursor.execute(f"UPDATE veriq_run_log_polls SET {invalid}")
                assert inconsistent.value.args[0] == 3819
            log = (
                "INSERT INTO veriq_run_system_logs (business_id,workspace_id,run_id,source_key,event_hash,"
                "event_at,level,service,message) VALUES (%s,%s,%s,'collector',%s,"
                "'2026-12-04 06:05:04.123456','INFO','api','redacted evidence')"
            )
            digest = "a" * 64
            cursor.execute(log, ["first", "evidence", "run", digest])
            assert cursor.lastrowid == 10000
            with pytest.raises(DatabaseError) as repeated_event:
                cursor.execute(log, ["replay", "evidence", "run", digest])
            assert repeated_event.value.args[0] == 1062
            with pytest.raises(DatabaseError) as cross_workspace:
                cursor.execute(log, ["crossed", "other", "run", digest])
            assert cross_workspace.value.args[0] == 1452
            with pytest.raises(DatabaseError) as unknown_run:
                cursor.execute(log, ["orphan", "evidence", "unknown", digest])
            assert unknown_run.value.args[0] == 1452
            with pytest.raises(DatabaseError) as invalid_digest:
                cursor.execute(log, ["invalid", "evidence", "run", "short"])
            assert invalid_digest.value.args[0] == 3819
            cursor.execute(
                "SELECT business_id, event_hash, message, deleted FROM veriq_run_system_logs"
            )
            assert cursor.fetchall() == (("first", digest, "redacted evidence", 0),)
            cursor.execute("DELETE FROM veriq_run_system_logs WHERE business_id='first'")
            cursor.execute("DELETE FROM veriq_runs WHERE business_id='run'")
            cursor.execute("SELECT id FROM veriq_run_log_polls")
            assert cursor.fetchall() == ()

    await run_orm_connection(alias, verify)
