"""Verify that the exact column shape and original audit values of a version snapshot can be restored within a.

Transaction, and that a replaced version record is not retained when validation fails.
"""

import json
from datetime import datetime
from uuid import uuid4

import pytest
from django.db import connections, transaction

from srv.config.django_setup import setup_django

from srv.resources.snapshot_io import encode_value, private_file
from srv.resources.snapshot_versions import decode_version_rows, restore_version_rows

_HEAD = "veriq_schema.0001_initial"
_FILE = "tables/veriq_schema_version.jsonl"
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
    "created_by": "SYSTEM:DJANGO",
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


def _read_row(connection):
    with connection.cursor() as cursor:
        cursor.execute("SELECT * FROM veriq_schema_version")
        columns = tuple(field[0] for field in cursor.description)
        return dict(zip(columns, cursor.fetchone(), strict=True))


@pytest.fixture
def version_store(django_db_blocker):
    """Use Django's current SQLite test database to verify that write points fully follow the caller's transaction.

    Physical MySQL restore runs separately.
    """
    setup_django()
    alias = "snapshot_" + uuid4().hex
    connections.databases[alias] = connections.configure_settings(
        {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}
    )["default"]
    with django_db_blocker.unblock():
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute(
                "CREATE TABLE veriq_schema_version (id INTEGER PRIMARY KEY, version_num VARCHAR(45) UNIQUE, "
                "deleted INTEGER, created_by VARCHAR(100), created_at datetime, "
                "updated_by VARCHAR(100), updated_at datetime)"
            )
            cursor.execute(
                "INSERT INTO veriq_schema_version VALUES (%s,%s,%s,%s,%s,%s,%s)",
                [_FRESH[key] for key in _COLUMNS],
            )
        try:
            yield connection
        finally:
            connection.close()
            del connections[alias]
            del connections.databases[alias]


def test_version_restore_preserves_archived_values_and_commits_with_caller(tmp_path, version_store):
    source, entry = _write_archive(tmp_path, _wire())
    rows = decode_version_rows(source, entry, [_HEAD])
    assert rows == [_ARCHIVED]

    with transaction.atomic(using=version_store.alias):
        restore_version_rows(version_store, tuple(_COLUMNS), rows)
    assert _read_row(version_store) == _ARCHIVED


def test_version_restore_rolls_back_with_later_caller_failure(version_store):
    with pytest.raises(RuntimeError, match="caller failed"):
        with transaction.atomic(using=version_store.alias):
            restore_version_rows(version_store, tuple(_COLUMNS), [_ARCHIVED])
            raise RuntimeError("caller failed")
    assert _read_row(version_store) == _FRESH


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
    with version_store.cursor() as cursor:
        cursor.execute("ALTER TABLE veriq_schema_version ADD COLUMN unexpected TEXT")
        cursor.execute("SELECT * FROM veriq_schema_version")
        reflected = tuple(field[0] for field in cursor.description)
    with transaction.atomic(using=version_store.alias):
        with pytest.raises(ValueError, match="BACKUP_COLUMNS_INCOMPATIBLE"):
            restore_version_rows(version_store, reflected, [_ARCHIVED])
        assert _read_row(version_store) == {**_FRESH, "unexpected": None}
