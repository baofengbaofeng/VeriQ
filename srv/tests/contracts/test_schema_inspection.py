"""Verify that the structure fingerprint is sensitive to unknown changes in comments, composite-relation position.

Trigger execution environment, without depending on business rows in the database.
"""

from srv.persistence import schema_inspection as inspection


class MetadataCursor:
    """Provide fixed return values for batch metadata queries.

    Structure-signature tests are then fully independent of connections and a specific MySQL process.
    """

    def __init__(self):
        self.rows = ()
        self.values = {}

    def execute(self, query):
        """Select the corresponding metadata using the production query as the key.

        Preserve composite relations' database-returned sorted members.
        """
        self.rows = self.values.get(query, ())

    def fetchall(self):
        """Return complete object metadata at once.

        This simulates how production signature reads consume the current cursor.
        """
        return self.rows


def test_shape_fingerprint_covers_comments_and_composite_order():
    """Verify that changing a column comment or the member order of a composite foreign key changes the fingerprint.

    The gate does not check only column and constraint names.
    """
    cursor = MetadataCursor()
    table = "veriq_example"
    columns = inspection._SHAPE_QUERIES["columns"]
    foreign = inspection._SHAPE_QUERIES["foreign_keys"]
    cursor.values[columns] = (
        (
            table,
            "id",
            1,
            "bigint",
            None,
            None,
            "NO",
            None,
            "auto_increment",
            "",
            "Identifier.",
            None,
        ),
    )
    pair = (
        (table, "fk_scope", 1, "scope", "parent", "scope", "RESTRICT", "RESTRICT", 1),
        (table, "fk_scope", 2, "owner", "parent", "person", "RESTRICT", "RESTRICT", 1),
    )
    cursor.values[foreign] = pair
    start = inspection.read_signatures(cursor)
    cursor.values[foreign] = pair[::-1]
    assert inspection.read_signatures(cursor) != start
    cursor.values[foreign] = pair
    row = list(cursor.values[columns][0])
    row[-2] = "Renamed."
    cursor.values[columns] = (tuple(row),)
    assert inspection.read_signatures(cursor) != start


def test_trigger_fingerprint_covers_action_order_and_sql_mode():
    """The same table, timing, and body must still preserve trigger execution order and SQL mode.

    Changing either one identifies drift.
    """
    cursor = MetadataCursor()
    statement = (
        "trg_catalog_ai",
        "veriq_catalog",
        "AFTER",
        "INSERT",
        1,
        "BEGIN SELECT 1; END",
        "STRICT_TRANS_TABLES",
        "utf8mb4",
        "utf8mb4_0900_ai_ci",
        "utf8mb4_0900_as_cs",
    )
    cursor.values[inspection._TRIGGERS] = (statement,)
    initial = inspection.read_trigger_signatures(cursor)
    assert initial["trg_catalog_ai"][0] == "veriq_catalog"
    for field, replacement in ((4, 2), (6, "NO_ENGINE_SUBSTITUTION")):
        changed = list(statement)
        changed[field] = replacement
        cursor.values[inspection._TRIGGERS] = (tuple(changed),)
        assert inspection.read_trigger_signatures(cursor) != initial


def test_scoped_monitoring_routine_reads_live_trigger_definitions():
    """Read exactly the current database's trigger projection and detect changed or removed definitions."""
    cursor = MetadataCursor()
    query = "CALL veriq_monitor.read_trigger_signatures(DATABASE())"
    trigger = ("one", "parent", "BEFORE", "INSERT", 1, "SET @a=1", "", "utf8mb4", "a", "b")
    cursor.values[query] = (trigger,)
    before = inspection.read_trigger_signatures(cursor, monitoring_routine=True)
    assert before["one"][0] == "parent"
    cursor.values[query] = (trigger[:5] + ("SET @a=2",) + trigger[6:],)
    assert inspection.read_trigger_signatures(cursor, monitoring_routine=True) != before
    cursor.values[query] = ()
    assert inspection.read_trigger_signatures(cursor, monitoring_routine=True) == {}
