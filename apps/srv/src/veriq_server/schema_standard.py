"""物理行号、稳定业务身份与数据库审计列的公共声明；业务键继续约束唯一性与跨工作区引用。"""

from hashlib import sha256
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    CheckConstraint,
    DateTime,
    DefaultClause,
    Index,
    Integer,
    JSON,
    MetaData,
    PrimaryKeyConstraint,
    String,
    Table,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.mysql import DATETIME, LONGBLOB
from sqlalchemy.schema import FetchedValue
from sqlalchemy.sql.elements import quoted_name

AUDIT_FALLBACK = "SYSTEM:UNATTRIBUTED"


def schema_name(prefix: str, table: str, purpose: str) -> str:
    """生成稳定的索引名，保留用途并把长标识限制在 MySQL 的六十四字符内。"""
    name = f"{prefix}_{table.removeprefix('veriq_')}_{purpose}"
    if len(name) <= 64:
        return name
    return name[:51] + "_" + sha256(name.encode()).hexdigest()[:12]


def database_default(column: Column[Any]) -> FetchedValue | None:
    """给普通必填列声明数据库默认，保留适用的 CHECK 和引用验证。"""
    if column.server_default is not None:
        return column.server_default
    if isinstance(column.type, (Text, JSON)) or str(column.type).upper().endswith("TEXT"):
        return None
    if column.default is not None and column.default.is_scalar:
        value = getattr(column.default, "arg", None)
        if isinstance(value, bool):
            return DefaultClause(text("1" if value else "0"))
        if isinstance(value, (int, float)):
            return DefaultClause(text(str(value)))
        if isinstance(value, str):
            return DefaultClause(value)
    if isinstance(column.type, (Integer, BigInteger, Boolean)):
        return DefaultClause(text("0"))
    if isinstance(column.type, DateTime):
        return DefaultClause("1970-01-01 00:00:00.000000")
    if isinstance(column.type, LONGBLOB):
        return DefaultClause(text("(X'')"))
    if isinstance(column.type, String):
        return DefaultClause("")
    raise TypeError(f"Explicit database default required: {column.table.name}.{column.name}")


def standard_table(name: str, metadata: MetaData, *args: Any, **kwargs: Any) -> Table:
    """声明真正的 BIGINT 物理主键，保留旧业务键供 ORM identity、外键与外部 UUID 契约使用。"""
    kwargs.setdefault("mysql_engine", "InnoDB")
    kwargs.setdefault("mysql_charset", "utf8mb4")
    kwargs.setdefault("mysql_collate", "utf8mb4_0900_as_cs")
    table = Table(name, metadata, *args, **kwargs)
    identity = list(table.primary_key.columns)
    if not identity:
        raise ValueError(f"Business identity is required: {name}")
    table.info["business_identity"] = [column.key for column in identity]
    if name == "veriq_installation":
        table.c.singleton_key.server_default = DefaultClause(text("1"))
        table.append_constraint(
            CheckConstraint("singleton_key = 1", name="ck_installation_singleton_key")
        )
    for column in identity:
        column.primary_key = False
        column.autoincrement = False
    table.append_column(Column("id", BigInteger, key="_db_id", nullable=False, autoincrement=True))
    table.append_constraint(PrimaryKeyConstraint("_db_id"))
    if not any(
        isinstance(c, UniqueConstraint) and list(c.columns) == identity for c in table.constraints
    ):
        table.append_constraint(UniqueConstraint(*identity))

    audit_keys: dict[str, str] = {}
    for field in ("created_by", "updated_by"):
        existing = table.c.get(
            "initiator_user_id" if field == "created_by" else "last_editor_user_id"
        )
        if existing is not None:
            # 旧列仍表达授权发起人/编辑人，其 ORM 属性和用户外键不受通用审计主体格式影响。
            existing.name = "initiator_user_id" if field == "created_by" else "last_editor_user_id"
            key = "_audit_" + field
        else:
            key = field
        table.append_column(
            Column(
                field,
                String(96, collation="ascii_bin"),
                key=key,
                nullable=False,
                server_default=AUDIT_FALLBACK,
            )
        )
        audit_keys[field] = key
    for field in ("created_at", "updated_at"):
        audit_column = table.c.get(field)
        if audit_column is None:
            audit_column = Column(field, DATETIME(fsp=6), nullable=False)
            table.append_column(audit_column)
        audit_column.nullable = False
        audit_column.server_default = DefaultClause(
            text(
                "CURRENT_TIMESTAMP(6)"
                + (" ON UPDATE CURRENT_TIMESTAMP(6)" if field == "updated_at" else "")
            )
        )
        audit_keys[field] = audit_column.key
    table.info["audit_keys"] = audit_keys
    for column in table.c:
        if column.key != "_db_id" and not column.nullable:
            column.server_default = database_default(column)
    for constraint in table.constraints:
        if isinstance(constraint, UniqueConstraint):
            purpose = "_".join(column.name for column in constraint.columns)
            constraint.name = schema_name("unq", name, purpose)
    for index in table.indexes:
        purpose = "_".join(column.name for column in index.columns)
        index.name = quoted_name(schema_name("unq" if index.unique else "idx", name, purpose), None)
    # 关系声明仍供 ORM 关联和备份验证使用。保留逻辑验证使用的左前缀索引，不生成物理键。
    available = [
        list(c.columns)
        for c in table.constraints
        if isinstance(c, (UniqueConstraint, PrimaryKeyConstraint))
    ]
    available.extend(list(index.columns) for index in table.indexes)
    for foreign in table.foreign_key_constraints:
        columns = [element.parent for element in foreign.elements]
        if not any(candidate[: len(columns)] == columns for candidate in available):
            Index(schema_name("idx", name, "_".join(c.name for c in columns)), *columns)
            available.append(columns)
        foreign.ddl_if(callable_=lambda *_args, **_kwargs: False)
    table.info["physical_standard"] = True
    return table
