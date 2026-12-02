"""验证版本快照的精确列形状及其原始审计值的事务恢复。"""

import json
from datetime import datetime

import pytest
from sqlalchemy import Column, DateTime, Integer, MetaData, String, Table, create_engine, select

from veriq_server.snapshot_io import encode_value, private_file
from veriq_server.snapshot_versions import decode_version_rows, restore_version_rows

_HEAD = "0041_relational_standard"
_FILE = "tables/veriq_alembic_version.jsonl"
_COLUMNS = ["id", "version_num", "deleted", "created_by", "created_at", "updated_by", "updated_at"]
_ARCHIVED = {
    "id": 71,
    "version_num": _HEAD,
    "deleted": 1,
    "created_at": datetime(2025, 8, 6, 12, 34, 56, 123456),
    "created_by": "SYSTEM:UNKNOWN_LEGACY",
    "updated_at": datetime(2026, 11, 7, 13, 35, 57, 234567),
    "updated_by": "SYSTEM:" + "a" * 93,
}
_FRESH = {
    **_ARCHIVED,
    "id": 1,
    "deleted": 0,
    "created_at": datetime(2026, 12, 1),
    "created_by": "SYSTEM:ALEMBIC",
    "updated_at": datetime(2026, 12, 1),
}


def _write_archive(tmp_path, *rows):
    source = tmp_path / "backup"
    source.mkdir(mode=0o700)
    private_file(
        source / _FILE,
        "".join(json.dumps(row) + "\n" for row in rows).encode(),
    )
    return source, {"file": _FILE, "rows": len(rows), "columns": list(_COLUMNS)}


def _wire():
    return {key: encode_value(value) for key, value in _ARCHIVED.items()}


@pytest.fixture
def version_store():
    engine = create_engine("sqlite://")
    table = Table(
        "veriq_alembic_version",
        MetaData(),
        Column("id", Integer, primary_key=True),
        Column("version_num", String(45), nullable=False, unique=True),
        Column("deleted", Integer, nullable=False),
        Column("created_by", String(100), nullable=False),
        Column("created_at", DateTime(), nullable=False),
        Column("updated_by", String(100), nullable=False),
        Column("updated_at", DateTime(), nullable=False),
    )
    with engine.begin() as connection:
        table.create(connection)
        connection.execute(table.insert(), [_FRESH])
    try:
        yield engine, table
    finally:
        engine.dispose()


def test_version_restore_preserves_archived_values_and_commits_with_caller(tmp_path, version_store):
    source, entry = _write_archive(tmp_path, _wire())
    rows = decode_version_rows(source, entry, [_HEAD])
    assert rows == [_ARCHIVED]

    engine, table = version_store
    with engine.begin() as connection:
        restore_version_rows(connection, table, rows)
    with engine.connect() as connection:
        assert dict(connection.execute(select(table)).mappings().one()) == _ARCHIVED


def test_version_restore_rolls_back_with_later_caller_failure(version_store):
    engine, table = version_store
    with pytest.raises(RuntimeError, match="caller failed"):
        with engine.begin() as connection:
            restore_version_rows(connection, table, [_ARCHIVED])
            raise RuntimeError("caller failed")
    with engine.connect() as connection:
        assert dict(connection.execute(select(table)).mappings().one()) == _FRESH


@pytest.mark.parametrize("rows", [True, "1", 0, 2])
def test_version_restore_rejects_invalid_declared_count(tmp_path, rows):
    source, entry = _write_archive(tmp_path, _wire())
    with pytest.raises(ValueError, match="BACKUP_SCHEMA_PAYLOAD_MISMATCH"):
        decode_version_rows(source, {**entry, "rows": rows}, [_HEAD])


@pytest.mark.parametrize(
    "columns", [["version_num"], [*_COLUMNS, "unused"], [*_COLUMNS, "id"], "version_num"]
)
def test_version_restore_rejects_metadata_without_exact_columns(tmp_path, columns):
    source, entry = _write_archive(tmp_path, _wire())
    with pytest.raises(ValueError, match="BACKUP_COLUMNS_INCOMPATIBLE"):
        decode_version_rows(source, {**entry, "columns": columns}, [_HEAD])


@pytest.mark.parametrize(
    "change",
    ["missing", "extra", "old-head", "extra-row", "duplicate-head", "duplicate-id", "missing-row"],
)
def test_version_restore_rejects_inconsistent_row_fields_heads_or_count(tmp_path, change):
    row = _wire()
    rows = [row]
    heads = [_HEAD]
    if change == "missing":
        del row["created_by"]
    elif change == "extra":
        row["unexpected"] = encode_value("unknown")
    elif change == "old-head":
        row["version_num"] = encode_value("0037_physical_schema")
    elif change == "extra-row":
        rows.append(row)
    elif change == "duplicate-head":
        heads.append("second_packaged_head")
        rows.append({**row, "id": encode_value(72)})
    elif change == "duplicate-id":
        heads.append("second_packaged_head")
        rows.append({**row, "version_num": encode_value(heads[-1])})
    elif change == "missing-row":
        rows.clear()
    source, entry = _write_archive(tmp_path, *rows)
    if change in {"extra-row", "missing-row"}:
        entry["rows"] = 1
    with pytest.raises(ValueError, match="BACKUP_(ROW_COLUMNS_INVALID|SCHEMA_PAYLOAD_MISMATCH)"):
        decode_version_rows(source, entry, heads)


@pytest.mark.parametrize(
    "field,value",
    [
        ("id", True),
        ("id", 0),
        ("id", 2**63),
        ("deleted", True),
        ("deleted", -1),
        ("deleted", 2),
        ("created_at", "2025-08-06T12:34:56.123456"),
        ("updated_at", datetime.fromisoformat("2026-11-07T13:35:57.234567+00:00")),
        ("created_by", "é"),
        ("updated_by", "a" * 101),
        ("updated_by", 5),
    ],
)
def test_version_restore_rejects_values_outside_database_types(tmp_path, field, value):
    source, entry = _write_archive(tmp_path, {**_wire(), field: encode_value(value)})
    with pytest.raises(ValueError, match="BACKUP_SCHEMA_PAYLOAD_MISMATCH"):
        decode_version_rows(source, entry, [_HEAD])


def test_version_restore_reuses_private_snapshot_path_gate(tmp_path):
    source, entry = _write_archive(tmp_path, _wire())
    link = source / "symlink.jsonl"
    link.symlink_to(source / _FILE)
    with pytest.raises(ValueError, match="SNAPSHOT_PATH_UNSAFE"):
        decode_version_rows(source, {**entry, "file": link.name}, [_HEAD])
    with pytest.raises(ValueError, match="SNAPSHOT_PATH_INVALID"):
        decode_version_rows(source, {**entry, "file": "../outside.jsonl"}, [_HEAD])


def test_version_restore_rejects_malformed_json_fields(tmp_path):
    source = tmp_path / "backup"
    source.mkdir(mode=0o700)
    wire = json.dumps(_wire())
    private_file(source / _FILE, (wire[:-1] + ', "id":{"kind":"json","value":9}}\n').encode())
    entry = {"file": _FILE, "rows": 1, "columns": list(_COLUMNS)}
    with pytest.raises(ValueError, match="BACKUP_SCHEMA_PAYLOAD_MISMATCH"):
        decode_version_rows(source, entry, [_HEAD])


def test_version_restore_rejects_drifted_target_columns_before_delete(version_store):
    engine, table = version_store
    with engine.begin() as connection:
        connection.exec_driver_sql("ALTER TABLE veriq_alembic_version ADD COLUMN unexpected TEXT")
        reflected = Table(table.name, MetaData(), autoload_with=connection)
        with pytest.raises(ValueError, match="BACKUP_COLUMNS_INCOMPATIBLE"):
            restore_version_rows(connection, reflected, [_ARCHIVED])
        assert dict(connection.execute(select(table)).mappings().one()) == _FRESH
