"""Correlate connection and cursor spans at the Django backend boundary; diagnostics record only the category, duration.

Downstream return status.
"""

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
    """Pass the cursor transport to Django unchanged, selecting only publicly safe SQL verbs from a fixed set.

    Not recording statements, values, or results.
    """
    words = statement.lstrip()[:16].upper().split(maxsplit=1)
    method = words[0] if words and words[0] in _METHODS else "OTHER"
    with outbound("mysql", "database.execute", method_name=method):
        return execute(statement, params, many, context)


class DatabaseWrapper(DjangoMySQL):
    """Preserve Django's original connection initialization, constraints, transactions, and exception mapping.

    Adding redacted result logs at the cursor and driver boundary.
    """

    def __init__(
        self, settings_dict: dict[str, Any], alias: str = DEFAULT_DB_ALIAS
    ) -> None:
        super().__init__(settings_dict, alias)
        self.execute_wrappers.append(_observe_cursor)

    def get_new_connection(self, conn_params: Any) -> Any:
        """Record results on the MySQL driver's first connection and reconnection.

        Preserving the driver parameters supplied by Django's current configuration.
        """
        with outbound("mysql", "database.connect", method_name="CONNECT"):
            return super().get_new_connection(conn_params)
