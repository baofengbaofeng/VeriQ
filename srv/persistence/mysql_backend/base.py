"""通过 Django 后端边界关联连接及游标跨度，诊断只记录类别、耗时和下游返回状态。"""

from collections.abc import Callable
from typing import Any

from django.db import DEFAULT_DB_ALIAS
from django.db.backends.mysql.base import DatabaseWrapper as DjangoMySQL

from srv.core.outbound import outbound

_METHODS = frozenset(
    {
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "REPLACE",
        "WITH",
        "SHOW",
        "SET",
        "CREATE",
        "ALTER",
        "DROP",
    }
)


def _observe_cursor(
    execute: Callable[..., Any],
    statement: str,
    params: Any,
    many: bool,
    context: dict[str, Any],
) -> Any:
    """游标传输原样交给 Django，只从固定集合选择可公开的 SQL 动词，不记录语句、值或结果。"""
    words = statement.lstrip()[:16].upper().split(maxsplit=1)
    method = words[0] if words and words[0] in _METHODS else "OTHER"
    with outbound("mysql", "database.execute", method_name=method):
        return execute(statement, params, many, context)


class DatabaseWrapper(DjangoMySQL):
    """保留 Django 原有连接初始化、约束、事务及异常映射，在游标与驱动边界加入脱敏结果日志。"""

    def __init__(
        self, settings_dict: dict[str, Any], alias: str = DEFAULT_DB_ALIAS
    ) -> None:
        super().__init__(settings_dict, alias)
        self.execute_wrappers.append(_observe_cursor)

    def get_new_connection(self, conn_params: Any) -> Any:
        """在 MySQL 驱动首次连接与重建连接时记录结果，保留 Django 当前配置提供的驱动参数。"""
        with outbound("mysql", "database.connect", method_name="CONNECT"):
            return super().get_new_connection(conn_params)
