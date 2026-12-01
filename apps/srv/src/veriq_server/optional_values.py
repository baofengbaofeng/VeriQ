"""使用存在标记与非空存储值表达逻辑可选值，保留真正的零值与空字节。"""

from datetime import datetime
from typing import Any, TypeVar

from sqlalchemy import Boolean, CheckConstraint, Table, case, event
from sqlalchemy.ext.hybrid import hybrid_property
from sqlalchemy.orm import ORMExecuteState, Session, mapped_column
from sqlalchemy.sql.elements import ClauseElement

from .schema_standard import schema_name

T = TypeVar("T")
ABSENT_TIME = datetime(1970, 1, 1)


def presence_flag() -> Any:
    """新建对象与数据库省略字段时均默认未设置。"""
    return mapped_column(Boolean, nullable=False, default=False, server_default="0")


def stored_value(name: str, datatype: Any, empty: Any, **kwargs: Any) -> Any:
    """声明规范空编码与非空物理列；存在标记独立决定该值是否生效。"""
    return mapped_column(
        name, datatype, nullable=False, default=empty, info={"absent_value": empty}, **kwargs
    )


def add_presence_checks(table: Table) -> Table:
    """限制存在标记和缺失值编码，登记可由批量映射展开的逻辑字段。"""
    for column in table.columns:
        if "absent_value" not in column.info:
            continue
        name = column.name
        empty = column.info["absent_value"]
        if isinstance(empty, (bytes, str)):
            absent = f"OCTET_LENGTH(`{name}`) = 0"
        elif isinstance(empty, datetime):
            absent = f"`{name}` = '1970-01-01 00:00:00.000000'"
        else:
            absent = f"`{name}` = 0"
        table.append_constraint(
            CheckConstraint(
                f"`has_{name}` IN (0,1) AND (`has_{name}` = 1 OR {absent})",
                name=schema_name("ck", table.name, "optional_" + name),
            )
        )
    table.info["optional_defaults"] = {
        column.name: column.info["absent_value"]
        for column in table.columns
        if "absent_value" in column.info
    }
    return table


def optional_value(name: str, empty: T) -> hybrid_property[T | None]:
    """实例读取保留 None；SQL 读取保留 NULL，批量更新在同一条语句内维护值和标记。"""
    flag = "has_" + name
    storage = name + "_value"

    def read(obj: Any) -> T | None:
        return getattr(obj, storage) if getattr(obj, flag) else None

    read.__name__ = name

    def write(obj: Any, value: T | None) -> None:
        setattr(obj, flag, value is not None)
        setattr(obj, storage, empty if value is None else value)

    def expression(cls: Any) -> Any:
        return case((getattr(cls, flag), getattr(cls, storage))).label(name)

    def update_expression(cls: Any, value: Any) -> list[tuple[Any, Any]]:
        if isinstance(value, ClauseElement) or hasattr(value, "__clause_element__"):
            return [
                (getattr(cls, flag), value.is_not(None)),
                (getattr(cls, storage), case((value.is_not(None), value), else_=empty)),
            ]
        return [
            (getattr(cls, flag), value is not None),
            (getattr(cls, storage), empty if value is None else value),
        ]

    return hybrid_property(read, write, expr=expression, update_expr=update_expression)


@event.listens_for(Session, "do_orm_execute", retval=True)
def expand_optional_bulk_values(execution: ORMExecuteState) -> Any:
    """SQLAlchemy 的逐行参数映射只识别映射列，将业务可选值展开为同一行的两列。"""
    if not execution.is_insert and not (execution.is_update and execution.is_executemany):
        return None
    mapper = execution.bind_mapper
    parameters = execution.parameters
    if mapper is None or not parameters or getattr(execution.statement, "select", None) is not None:
        return None
    table = mapper.local_table
    if not isinstance(table, Table):
        return None
    defaults = table.info.get("optional_defaults", {})
    rows = parameters if isinstance(parameters, list) else [parameters]
    if not any(defaults.keys() & row.keys() for row in rows):
        return None
    expanded = []
    for row in rows:
        values = dict(row)
        for name in defaults.keys() & row.keys():
            value = row[name]
            values[name + "_value"] = defaults[name] if value is None else value
            values["has_" + name] = value is not None
        expanded.append(values)
    return execution.invoke_statement(
        params=expanded if isinstance(parameters, list) else expanded[0]
    )
