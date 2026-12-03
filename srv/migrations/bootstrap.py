"""执行 Django 的首次 MySQL 物理迁移，逐个提交建表及触发器，并安全恢复已确认的初始化前缀。"""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from django.db import transaction

from srv.migrations.mysql_initial import (
    APP_LABEL,
    AUDITED_TABLE,
    INITIAL_HEAD,
    INITIAL_ID,
    INITIALIZING,
    RECORDER_TABLE,
    SCHEMA_ACTOR,
    initial_inventory,
    initial_table_statements,
    initial_trigger_statements,
)
from srv.persistence.schema_inspection import read_signatures, read_trigger_signatures
from srv.persistence.schema_integrity import recorder_rows, schema_session_violations

if TYPE_CHECKING:
    from django.db.backends.base.schema import BaseDatabaseSchemaEditor
    from django.db.backends.utils import CursorWrapper

_INSTALLATION = "veriq_installation"
_SEED = (INITIAL_ID, 1, 0, "", "", 0, 0, 0, SCHEMA_ACTOR, SCHEMA_ACTOR)
_AUDIT = (INITIAL_ID, INITIAL_HEAD, 0, SCHEMA_ACTOR, SCHEMA_ACTOR)


@dataclass(frozen=True)
class InitialProgress:
    """记录已核对的首次安装进度，仅允许经过完整匹配的 SQL 前缀再次进入同一 Django 迁移。"""

    tables: int
    triggers: int
    seeded: bool


def _prefix_length(expected: tuple[str, ...], actual: set[str]) -> int:
    """仅接受发行安装顺序中从首项开始的完整前缀，拒绝缺少中间步骤或已经预建后续表的初始化状态。"""
    if set(expected[: len(actual)]) != actual:
        raise RuntimeError("MIGRATION_UNRECOGNIZED_PREFIX")
    return len(actual)


def _seed_state(cursor: "CursorWrapper", tables: set[str], complete: bool) -> bool:
    """中断恢复只接受未投入使用的表和单次提交的两个种子行，任何业务数据均拒绝关闭外键检查。"""
    for table in tables - {_INSTALLATION, AUDITED_TABLE}:
        cursor.execute(f"SELECT 1 FROM `{table}` LIMIT 1")
        if cursor.fetchone() is not None:
            raise RuntimeError("MIGRATION_PENDING_SCHEMA_HAS_DATA")
    installation = ()
    if _INSTALLATION in tables:
        cursor.execute(
            f"SELECT id, singleton_key, initialized, setup_secret_hash, file_volume_id, "
            "has_setup_secret_hash, has_file_volume_id, deleted, created_by, updated_by "
            f"FROM `{_INSTALLATION}` LIMIT 2"
        )
        installation = tuple(cursor.fetchall())
    audited = ()
    if AUDITED_TABLE in tables:
        cursor.execute(
            f"SELECT id, version_num, deleted, created_by, updated_by FROM `{AUDITED_TABLE}` LIMIT 2"
        )
        audited = tuple(cursor.fetchall())
    if not installation and not audited:
        return False
    if complete and installation == (_SEED,) and audited == (_AUDIT,):
        return True
    raise RuntimeError("MIGRATION_PENDING_SCHEMA_HAS_DATA")


def _inspect_progress(cursor: "CursorWrapper") -> InitialProgress:
    """由物理表、触发器签名与已提交的种子行重建进度，在全部校验通过前不执行任何表变更。"""
    if recorder_rows(cursor) != ((APP_LABEL, INITIALIZING),) or schema_session_violations(cursor):
        raise RuntimeError("MIGRATION_INITIALIZATION_UNCONFIRMED")
    inventory = initial_inventory()
    tables = read_signatures(cursor)
    for table, signature in tables.items():
        if inventory["tables"].get(table) != signature:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    triggers = read_trigger_signatures(cursor)
    for name, definition in triggers.items():
        if inventory["triggers"].get(name) != definition:
            raise RuntimeError("MIGRATION_SCHEMA_DRIFT")
    application_tables = set(tables) - {RECORDER_TABLE}
    table_ddl = initial_table_statements()
    trigger_ddl = initial_trigger_statements()
    if table_ddl.keys() != inventory["tables"].keys() - {RECORDER_TABLE} or (
        trigger_ddl.keys() != inventory["triggers"].keys()
    ):
        raise RuntimeError("MIGRATION_ASSET_INVALID")
    table_count = _prefix_length(tuple(table_ddl), application_tables)
    trigger_count = _prefix_length(tuple(trigger_ddl), set(triggers))
    if trigger_count and table_count != len(table_ddl):
        raise RuntimeError("MIGRATION_UNRECOGNIZED_PREFIX")
    seeded = _seed_state(cursor, application_tables, trigger_count == len(trigger_ddl))
    return InitialProgress(table_count, trigger_count, seeded)


def _create_missing(cursor: "CursorWrapper", progress: InitialProgress) -> None:
    """在单一迁移会话中创建尚不存在的表和触发器，继续前始终恢复外键检查和原 SQL 执行环境。"""
    inventory = initial_inventory()
    tables = tuple(initial_table_statements().values())[progress.tables :]
    triggers = tuple(initial_trigger_statements().values())[progress.triggers :]
    cursor.execute("SELECT @@SESSION.sql_mode, @@SESSION.collation_connection")
    sql_mode, collation = cursor.fetchone()
    cursor.execute(
        "SET SESSION sql_mode=%s, collation_connection=%s",
        (inventory["sql_mode"], inventory["collation_connection"]),
    )
    try:
        if tables:
            # MySQL 的原生复合外键允许循环引用，只有尚未写入业务数据的安装才能分批创建完整定义。
            cursor.execute("SET SESSION FOREIGN_KEY_CHECKS=0")
            try:
                for statement in tables:
                    cursor.execute(statement)
            finally:
                cursor.execute("SET SESSION FOREIGN_KEY_CHECKS=1")
        for statement in triggers:
            cursor.execute(statement)
    finally:
        cursor.execute("SET SESSION sql_mode=%s, collation_connection=%s", (sql_mode, collation))


def _seed(cursor: "CursorWrapper") -> None:
    """在一个事务内写入固定首行号的安装单例与审计记录，使回滚和重试不会因自增号预分配发生身份变化。"""
    cursor.execute(
        f"INSERT INTO `{_INSTALLATION}` (id, singleton_key, created_by, updated_by) "
        "VALUES (%s, 1, %s, %s)",
        (INITIAL_ID, SCHEMA_ACTOR, SCHEMA_ACTOR),
    )
    cursor.execute(
        f"INSERT INTO `{AUDITED_TABLE}` (id, version_num) VALUES (%s, %s)",
        (INITIAL_ID, INITIAL_HEAD),
    )


def install_mysql_schema(_models: object, schema_editor: "BaseDatabaseSchemaEditor") -> None:
    """仅在显式命名锁和已持久化的安装记录保护下执行 Django 的前向迁移，禁止伪装已完成的安装。"""
    connection = schema_editor.connection
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT IS_USED_LOCK(CONCAT('veriq_migrate_', LEFT(SHA2(DATABASE(),256),48))) "
            "<=> CONNECTION_ID()"
        )
        if cursor.fetchone() != (1,):
            raise RuntimeError("MIGRATION_LOCK_REQUIRED")
        progress = _inspect_progress(cursor)
        _create_missing(cursor, progress)
        if not progress.seeded:
            with transaction.atomic(using=connection.alias):
                _seed(cursor)
        if not _inspect_progress(cursor).seeded:
            raise RuntimeError("MIGRATION_INITIALIZATION_UNCONFIRMED")
