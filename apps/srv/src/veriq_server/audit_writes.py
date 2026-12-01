"""将可信审计主体绑定到同一数据库事务内的 ORM 与批量写入。"""

from collections.abc import Mapping, Sequence
from typing import Any, TypeVar, cast

from sqlalchemy import Table, event, inspect, literal
from sqlalchemy.orm import ORMExecuteState, Session
from sqlalchemy.sql.dml import Insert, Update

from .audit_context import audit_actor


@event.listens_for(Session, "before_flush")
def stamp_orm_audit(session: Session, context: Any, instances: Any) -> None:
    """创建与修改使用当前可信主体；创建审计在对象后续修改时保持不变。"""
    actor = audit_actor()
    for instance in list(session.new) + list(session.dirty):
        state = inspect(instance)
        table = state.mapper.local_table
        keys = table.info.get("audit_keys")
        if not keys:
            continue
        attributes = {
            name: state.mapper.get_property_by_column(table.c[key]).key
            for name, key in keys.items()
        }
        if state.pending:
            setattr(instance, attributes["created_by"], actor)
        else:
            if not session.is_modified(instance, include_collections=False):
                continue
            for name in ("created_by", "created_at"):
                attribute = attributes[name]
                history = state.attrs[attribute].history
                if history.has_changes():
                    if not history.deleted:
                        raise ValueError("Creation audit fields are immutable")
                    setattr(instance, attribute, history.deleted[0])
        setattr(instance, attributes["updated_by"], actor)


@event.listens_for(Session, "do_orm_execute")
def stamp_statement_audit(execution: ORMExecuteState) -> None:
    """覆盖 Session 发出的 ORM/Core 和 executemany 写入，不让批量路径绕过真实主体。"""
    if not (execution.is_insert or execution.is_update):
        return
    statement = cast(Insert | Update, execution.statement)
    table = statement.table
    if not isinstance(table, Table):
        return
    keys = table.info.get("audit_keys")
    if not keys:
        return
    if execution.is_insert and execution.execution_options.get("veriq_audit_bound"):
        return
    actor = audit_actor()
    names = ("created_by", "updated_by") if execution.is_insert else ("updated_by",)
    values = {table.c[keys[name]]: actor for name in names}
    if execution.is_update:
        mapper = execution.bind_mapper
        for name in ("created_by", "created_at"):
            column = table.c[keys[name]]
            # ORM 同步需要带 mapper 注解的属性表达式；裸 Column 会使原值过期并触发异步隐式 I/O。
            values[column] = (
                getattr(mapper.class_, mapper.get_property_by_column(column).key)
                if mapper is not None
                else column
            )
    values.update({column.key: value for column, value in list(values.items())})
    execution.statement = statement.values(values)
    # Bulk ORM 参数按属性名解析，Core 参数按列 key 解析，两种都以可信值覆盖批次中的显式伪造值。
    parameters = execution.parameters
    if parameters:
        mapper = execution.bind_mapper
        for row in parameters if isinstance(parameters, list) else [parameters]:
            for name in names:
                column = table.c[keys[name]]
                attribute = (
                    mapper.get_property_by_column(column).key if mapper is not None else column.key
                )
                row[attribute] = actor


InsertType = TypeVar("InsertType", bound=Insert)


def audited_insert_select(
    statement: InsertType, names: Sequence[Any], selection: Any
) -> InsertType:
    """在构造 INSERT SELECT 时加入可信审计，保留 SELECT 及后续方言 upsert 的形状。"""
    table = statement.table
    if not isinstance(table, Table):
        raise ValueError("Audited insertion requires a physical table")
    keys = table.info["audit_keys"]
    columns = [table.c[keys[name]] for name in ("created_by", "updated_by")]
    if any(isinstance(name, str) and name in {c.name for c in columns} for name in names):
        raise ValueError("Insert source cannot supply audit actors")
    actor = audit_actor()
    return statement.from_select(
        [*names, *columns], selection.add_columns(literal(actor), literal(actor))
    ).execution_options(veriq_audit_bound=True)


def audited_insert_rows(statement: InsertType, rows: Sequence[Mapping[str, Any]]) -> InsertType:
    """显式多行 VALUES 逐行绑定可信主体，不混入单行 VALUES 而改变 SQL 构造。"""
    table = statement.table
    if not isinstance(table, Table):
        raise ValueError("Audited insertion requires a physical table")
    keys = table.info["audit_keys"]
    actors = {keys[name]: audit_actor() for name in ("created_by", "updated_by")}
    return statement.values([dict(row, **actors) for row in rows]).execution_options(
        veriq_audit_bound=True
    )
