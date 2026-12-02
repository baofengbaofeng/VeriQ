"""核对 MySQL 迁移头的列顺序、字符串宽度、注释和原生关联。"""

import re

import pytest

from test_physical_schema_migration_mysql import _change_revision
from veriq_server.migrations.relational_standard_0041 import current_schema_shapes
from veriq_server.schema_integrity import inspect_schema_integrity

_AUDIT_TAIL = ["deleted", "created_by", "created_at", "updated_by", "updated_at"]
_WIDTHS = {10, 16, 45, 100, 200, 255, 512}


async def test_mysql_head_uses_the_relational_standard(migration_database):
    connection = migration_database
    await _change_revision(connection, "head")
    tables = (
        await connection.exec_driver_sql(
            "SELECT TABLE_NAME, TABLE_COMMENT FROM INFORMATION_SCHEMA.TABLES "
            "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'"
        )
    ).all()
    assert len(tables) == 84
    await connection.exec_driver_sql("SET SESSION information_schema_stats_expiry=0")
    sequence = (
        await connection.exec_driver_sql(
            "SELECT MIN(AUTO_INCREMENT) FROM INFORMATION_SCHEMA.TABLES "
            "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'"
        )
    ).scalar_one()
    assert sequence == 10000
    for name, comment in tables:
        fields = (
            await connection.exec_driver_sql(
                "SELECT COLUMN_NAME,COLUMN_TYPE,COLUMN_COMMENT "
                "FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
                "AND TABLE_NAME=%s ORDER BY ORDINAL_POSITION",
                (name,),
            )
        ).all()
        assert fields[0][0] == "id", name
        assert [field[0] for field in fields[-5:]] == _AUDIT_TAIL, name
        assert comment and comment.isascii(), name
        for column, dtype, note in fields:
            assert note and note.isascii(), (name, column)
            width = re.fullmatch(r"varchar\((\d+)\)", dtype)
            assert width is None or int(width[1]) in _WIDTHS, (name, column, dtype)
    dtype = (
        await connection.exec_driver_sql(
            "SELECT DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS "
            "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='veriq_ai_providers' "
            "AND COLUMN_NAME='public_base_url'"
        )
    ).scalar_one()
    assert dtype == "text"
    constraints = (
        (
            await connection.exec_driver_sql(
                "SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS "
                "WHERE CONSTRAINT_SCHEMA=DATABASE()"
            )
        )
        .scalars()
        .all()
    )
    assert len(constraints) == 136
    assert all(name.startswith("fk_") for name in constraints)
    triggers = (
        (
            await connection.exec_driver_sql(
                "SELECT TRIGGER_NAME FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()"
            )
        )
        .scalars()
        .all()
    )
    assert len(triggers) == 104
    assert not any(name.startswith("trg_ref_") for name in triggers)
    expected, _ = current_schema_shapes()
    assert not await connection.run_sync(inspect_schema_integrity, set(expected))


async def test_mysql_upgrade_preserves_ids_deletion_and_sequence_floor(migration_database):
    connection = migration_database
    await _change_revision(connection, "0040_logical_references")
    await connection.exec_driver_sql(
        "INSERT INTO veriq_workspaces(id,business_id,`key`) VALUES (12,'space','space')"
    )
    original = "https://example.test/" + "a" * 1700
    await connection.exec_driver_sql(
        "INSERT INTO veriq_ai_providers "
        "(id,business_id,workspace_id,config,deleted,public_base_url,has_public_base_url) "
        "VALUES (19,'provider','space',JSON_OBJECT(),1,%s,1)",
        (original,),
    )
    await connection.exec_driver_sql("ALTER TABLE veriq_ai_providers AUTO_INCREMENT=18000")
    await _change_revision(connection, "0041_relational_standard")
    assert (
        await connection.exec_driver_sql(
            "SELECT id,deleted,public_base_url FROM veriq_ai_providers WHERE business_id='provider'"
        )
    ).one() == (19, 1, original)
    await connection.exec_driver_sql(
        "INSERT INTO veriq_ai_providers(business_id,workspace_id,config) "
        "VALUES ('replacement','space',JSON_OBJECT())"
    )
    await connection.exec_driver_sql(
        "INSERT INTO veriq_users(business_id,email) VALUES ('new-user','new@example.test')"
    )
    assert (
        await connection.exec_driver_sql(
            "SELECT id,deleted FROM veriq_ai_providers WHERE business_id='replacement'"
        )
    ).one() == (18000, 0)
    assert (
        await connection.exec_driver_sql(
            "SELECT id,deleted FROM veriq_users WHERE business_id='new-user'"
        )
    ).one() == (10000, 0)


async def test_mysql_upgrade_resumes_after_a_committed_table_rebuild(
    migration_database, monkeypatch
):
    from veriq_server.migrations import relational_standard_0041 as migration

    connection = migration_database
    await _change_revision(connection, "0040_logical_references")
    original = migration._alter

    def interrupt(sync, table, clauses):
        original(sync, table, clauses)
        if table == "veriq_alembic_version":
            raise RuntimeError("controlled interruption after first phase commit")

    with monkeypatch.context() as patch:
        patch.setattr(migration, "_alter", interrupt)
        with pytest.raises(RuntimeError, match="controlled interruption"):
            await _change_revision(connection, "0041_relational_standard")
    await connection.rollback()
    assert (
        await connection.exec_driver_sql("SELECT version_num FROM veriq_alembic_version")
    ).scalar_one() == "0040_logical_references"
    await _change_revision(connection, "0041_relational_standard")
    expected, _ = current_schema_shapes()
    assert not await connection.run_sync(inspect_schema_integrity, set(expected))
