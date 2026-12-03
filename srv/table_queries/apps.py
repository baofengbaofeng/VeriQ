"""The shared query app registers temporary-table context and row values.

Letting each business domain reuse queries through the existing working copy and pagination protocol.
"""

from django.apps import AppConfig


class TableQueriesConfig(AppConfig):
    """Temporary query models use an independent label to mark working-copy state.

    Each business interface remains responsible for deciding the current caller's data scope.
    """

    name = "srv.table_queries"
    label = "veriq_table_queries"
