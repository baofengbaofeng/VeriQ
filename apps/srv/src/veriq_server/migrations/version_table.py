"""Alembic 的 MySQL 版本表声明及 0037 引导升级。"""

from collections.abc import Callable
from typing import Any

from alembic.ddl.mysql import MySQLImpl
from alembic.runtime.migration import MigrationContext, MigrationInfo
import sqlalchemy as sa
from sqlalchemy.dialects.mysql import DATETIME
from sqlalchemy.engine import Connection

VERSION_TABLE = "veriq_alembic_version"
VERSION_INDEX = "unq_alembic_version_version_num"
UNKNOWN_LEGACY = "SYSTEM:UNKNOWN_LEGACY"
ALEMBIC_ACTOR = "SYSTEM:ALEMBIC"
CURRENT_TIME = "CURRENT_TIMESTAMP(6)"
PHYSICAL_SCHEMA_REVISION = "0037_physical_schema"


class VeriQMySQLImpl(MySQLImpl):
    """按 Alembic 的 dialect 注册机制使用公开 version_table_impl 扩展点。"""

    __dialect__ = "mysql"

    def version_table_impl(
        self,
        *,
        version_table: str,
        version_table_schema: str | None,
        version_table_pk: bool,
        **kw: Any,
    ) -> sa.Table:
        """版本更新继续由 Alembic 按 version_num 定位，代理行号由 MySQL 分配。"""
        if version_table != VERSION_TABLE:
            return super().version_table_impl(
                version_table=version_table,
                version_table_schema=version_table_schema,
                version_table_pk=version_table_pk,
                **kw,
            )
        return sa.Table(
            version_table,
            sa.MetaData(),
            sa.Column("id", sa.BigInteger, primary_key=True, autoincrement=True),
            sa.Column(
                "version_num",
                sa.String(32, collation="ascii_bin"),
                nullable=False,
                server_default="",
            ),
            sa.Column(
                "created_at", DATETIME(fsp=6), nullable=False, server_default=sa.text(CURRENT_TIME)
            ),
            sa.Column(
                "created_by",
                sa.String(96, collation="ascii_bin"),
                nullable=False,
                server_default=ALEMBIC_ACTOR,
            ),
            sa.Column(
                "updated_at",
                DATETIME(fsp=6),
                nullable=False,
                server_default=sa.text(f"{CURRENT_TIME} ON UPDATE {CURRENT_TIME}"),
            ),
            sa.Column(
                "updated_by",
                sa.String(96, collation="ascii_bin"),
                nullable=False,
                server_default=ALEMBIC_ACTOR,
            ),
            sa.UniqueConstraint("version_num", name=VERSION_INDEX),
            schema=version_table_schema,
            mysql_engine="InnoDB",
            mysql_charset="utf8mb4",
            mysql_collate="utf8mb4_0900_as_cs",
        )


def version_audit_callback(connection: Connection) -> Callable[..., None]:
    """在 Alembic 提交当次版本步骤前标注真正变化的版本记录。"""
    physical: bool | None = None

    def apply_audit(
        *, ctx: MigrationContext, step: MigrationInfo, heads: set[str], run_args: dict[str, Any]
    ) -> None:
        nonlocal physical
        destinations = heads.intersection(step.destination_revision_ids)
        if not destinations:
            return
        if physical is None or (not physical and step.up_revision_id == PHYSICAL_SCHEMA_REVISION):
            physical = any(
                column["name"] == "updated_by"
                for column in sa.inspect(connection).get_columns(VERSION_TABLE)
            )
        if physical:
            connection.execute(
                sa.text(
                    f"UPDATE {VERSION_TABLE} SET updated_by=:actor, updated_at=updated_at "
                    "WHERE version_num IN :revisions"
                ).bindparams(sa.bindparam("revisions", expanding=True)),
                {"actor": ALEMBIC_ACTOR, "revisions": sorted(destinations)},
            )

    return apply_audit


def inspect_0037_version_table(connection: Connection, legacy_revision: str) -> tuple[bool, bool]:
    """核对 0037 起始版本及版本表形状，识别旧表和等待切换操作者默认值的表。"""
    inspector = sa.inspect(connection)
    columns = {column["name"]: column for column in inspector.get_columns(VERSION_TABLE)}
    primary = inspector.get_pk_constraint(VERSION_TABLE)["constrained_columns"]
    old = set(columns) == {"version_num"} and primary == ["version_num"]
    physical = set(columns) == {
        "version_num",
        "id",
        "created_at",
        "created_by",
        "updated_at",
        "updated_by",
    } and primary == ["id"]
    if not (old or physical):
        raise RuntimeError("Unexpected Alembic version table shape")
    version_column = columns["version_num"]
    version_type = version_column["type"]
    if (
        not isinstance(version_type, sa.String)
        or version_type.length != 32
        or any(column["nullable"] for column in columns.values())
        or inspector.get_foreign_keys(VERSION_TABLE)
        or inspector.get_check_constraints(VERSION_TABLE)
    ):
        raise RuntimeError("Unexpected Alembic version column or constraints")
    if connection.exec_driver_sql(f"SELECT version_num FROM {VERSION_TABLE}").scalars().all() != [
        legacy_revision
    ]:
        raise RuntimeError("Unexpected Alembic version rows for 0037")
    index = [
        (i["name"], i["unique"], i["column_names"]) for i in inspector.get_indexes(VERSION_TABLE)
    ]
    if old:
        if index or version_column["default"] is not None:
            raise RuntimeError("Unexpected legacy Alembic version table index or default")
        return True, False

    if index != [(VERSION_INDEX, True, ["version_num"])]:
        raise RuntimeError("Unexpected Alembic version table index")
    identity = columns["id"]
    if (
        not isinstance(identity["type"], sa.BigInteger)
        or identity.get("autoincrement") is not True
        or identity["default"] is not None
        or version_type.collation != "ascii_bin"
        or version_column["default"] != "''"
    ):
        raise RuntimeError("Unexpected Alembic version identity or version default")
    for name, expected_default in (
        ("created_at", CURRENT_TIME),
        ("updated_at", f"{CURRENT_TIME} ON UPDATE {CURRENT_TIME}"),
    ):
        temporal = columns[name]
        temporal_type = temporal["type"]
        if (
            not isinstance(temporal_type, DATETIME)
            or temporal_type.fsp != 6
            or (temporal["default"] or "").upper() != expected_default
        ):
            raise RuntimeError("Unexpected Alembic version table audit time")
    for name in ("created_by", "updated_by"):
        actor_type = columns[name]["type"]
        if (
            not isinstance(actor_type, sa.String)
            or actor_type.length != 96
            or actor_type.collation != "ascii_bin"
        ):
            raise RuntimeError("Unexpected Alembic version table audit actor")
    defaults = [columns[name]["default"] for name in ("created_by", "updated_by")]
    if defaults not in ([f"'{UNKNOWN_LEGACY}'"] * 2, [f"'{ALEMBIC_ACTOR}'"] * 2):
        raise RuntimeError("Unexpected Alembic version table audit defaults")
    return False, defaults[0] == f"'{UNKNOWN_LEGACY}'"


def bootstrap_0037_version_table(connection: Connection, *, old: bool, pending: bool) -> None:
    """把既有 version_num 原样保留为业务唯一键，再交给 Alembic 推进版本。"""
    if old:
        connection.exec_driver_sql(
            f"ALTER TABLE {VERSION_TABLE} DROP PRIMARY KEY, "
            "ADD COLUMN id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST, "
            "MODIFY COLUMN version_num VARCHAR(32) COLLATE ascii_bin NOT NULL DEFAULT '', "
            f"ADD UNIQUE INDEX {VERSION_INDEX} (version_num), "
            f"ADD COLUMN created_at DATETIME(6) NOT NULL DEFAULT {CURRENT_TIME}, "
            f"ADD COLUMN created_by VARCHAR(96) COLLATE ascii_bin NOT NULL DEFAULT '{UNKNOWN_LEGACY}', "
            f"ADD COLUMN updated_at DATETIME(6) NOT NULL DEFAULT {CURRENT_TIME} "
            f"ON UPDATE {CURRENT_TIME}, "
            f"ADD COLUMN updated_by VARCHAR(96) COLLATE ascii_bin NOT NULL DEFAULT '{UNKNOWN_LEGACY}'"
        )
    if old or pending:
        connection.exec_driver_sql(
            f"ALTER TABLE {VERSION_TABLE} ALTER COLUMN created_by SET DEFAULT '{ALEMBIC_ACTOR}', "
            f"ALTER COLUMN updated_by SET DEFAULT '{ALEMBIC_ACTOR}'"
        )
