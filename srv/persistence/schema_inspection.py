"""Batch-read physical definitions from the current MySQL database, compute signatures excluding runtime state.

Preserve derived-relation trigger definitions and execution environment.
"""

from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from typing import Any, Protocol

# Queries select only metadata that affects physical definitions, so actual row counts, index estimates, current
# auto-increment sequence, and trigger creation times do not change the signature.
_SHAPE_QUERIES = {
    "tables": """SELECT table_name, 'definition', table_type, engine, row_format, table_collation,
        table_comment, create_options
        FROM information_schema.tables WHERE table_schema=DATABASE()""",
    "columns": """SELECT table_name, column_name, ordinal_position, column_type, character_set_name,
        collation_name, is_nullable, column_default, extra, generation_expression, column_comment, srs_id
        FROM information_schema.columns WHERE table_schema=DATABASE()""",
    "indexes": """SELECT table_name, index_name, seq_in_index, column_name, non_unique, index_type,
        collation, sub_part, is_visible, expression, comment, index_comment FROM information_schema.statistics
        WHERE table_schema=DATABASE() ORDER BY table_name, index_name, seq_in_index""",
    "foreign_keys": """SELECT k.table_name, k.constraint_name, k.ordinal_position, k.column_name,
        k.referenced_table_name, k.referenced_column_name, r.delete_rule, r.update_rule,
        k.referenced_table_schema=DATABASE()
        FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r
        ON k.constraint_schema=r.constraint_schema AND k.table_name=r.table_name AND k.constraint_name=r.constraint_name
        WHERE k.table_schema=DATABASE() ORDER BY k.table_name,k.constraint_name,k.ordinal_position""",
    "checks": """SELECT t.table_name, c.constraint_name, c.check_clause, t.enforced
        FROM information_schema.check_constraints c JOIN information_schema.table_constraints t
        ON t.constraint_schema=c.constraint_schema AND t.constraint_name=c.constraint_name
        WHERE t.table_schema=DATABASE() AND t.constraint_type='CHECK'""",
    "partitions": """SELECT table_name, partition_name, partition_ordinal_position, subpartition_name,
        subpartition_ordinal_position, partition_method, subpartition_method, partition_expression,
        subpartition_expression, partition_description, partition_comment, tablespace_name
        FROM information_schema.partitions WHERE table_schema=DATABASE() AND partition_name IS NOT NULL
        ORDER BY table_name, partition_ordinal_position, subpartition_ordinal_position""",
}
_TRIGGERS = """SELECT trigger_name, event_object_table, action_timing, event_manipulation,
    action_order, action_statement, sql_mode, character_set_client, collation_connection, database_collation
    FROM information_schema.triggers WHERE trigger_schema=DATABASE()"""


class SchemaCursor(Protocol):
    """Declare the minimal cursor interface for a batch structure check to read all results.

    Letting the check reuse the database connection the caller already opened.
    """

    def execute(self, query: str) -> Any:
        """Submit metadata queries in the database session held by the caller, so installation locks.

        The current database, and session checks reuse the same connection.
        """
        ...

    def fetchall(self) -> Any:
        """Read all physical definition records from the current result set at once.

        Leaving the upper layer to group by table and object and then generate the structure signature with a stable
        encoding.
        """
        ...


@dataclass(frozen=True, order=True)
class SchemaViolation:
    """Record only the table, rule number, and field or object name where the structure lives.

    For diagnostic location without collecting business values or login information.
    """

    table: str
    rule: int
    column: str


def _fingerprint(definition: object) -> str:
    """Encode table and trigger definitions uniformly as stable, compact ASCII JSON.

    The fingerprint is independent of database connection identity.
    """
    encoded = json.dumps(definition, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return sha256(encoded.encode("ascii")).hexdigest()


def read_signatures(cursor: SchemaCursor) -> dict[str, str]:
    """Batch-read tables, columns, indexes, and constraints in the current database session, group each object by name.

    Sign it with a stable JSON encoding.
    """
    shapes: dict[str, dict[str, dict[str, list[list[Any]]]]] = defaultdict(
        lambda: {kind: {} for kind in _SHAPE_QUERIES}
    )
    for kind, sql in _SHAPE_QUERIES.items():
        cursor.execute(sql)
        for table, name, *values in cursor.fetchall():
            shapes[table][kind].setdefault(name, []).append(values)
    return {table: _fingerprint(shape) for table, shape in shapes.items()}


def read_trigger_signatures(
    cursor: SchemaCursor, *, monitoring_routine: bool = False
) -> dict[str, tuple[str, str]]:
    """Return the owning table and definition signature by trigger name, preserving the original statement, timing.

    Relative execution order, character set, and table-creation SQL mode.
    """
    query = (
        "CALL veriq_monitor.read_trigger_signatures(DATABASE())"
        if monitoring_routine
        else _TRIGGERS
    )
    cursor.execute(query)
    return {
        name: (definition[0], _fingerprint(definition)) for name, *definition in cursor.fetchall()
    }
