"""验证结构指纹对注释、复合关系位置和触发器执行环境的未知变动敏感，且不依赖库内业务行。"""

from srv.persistence import schema_inspection as inspection


class MetadataCursor:
    """提供批量元数据查询的固定返回值，使结构签名测试完全独立于连接和具体的 MySQL 进程。"""

    def __init__(self):
        self.rows = ()
        self.values = {}

    def execute(self, query):
        """以生产查询为键选择对应的元数据，保留复合关系按数据库返回的已排序成员。"""
        self.rows = self.values.get(query, ())

    def fetchall(self):
        """一次返回完整对象元数据，模拟生产签名读取对当前游标的读取方式。"""
        return self.rows


def test_shape_fingerprint_covers_comments_and_composite_order():
    """验证改变列注释或复合外键成员顺序都会使指纹不同，以免门禁只核对列及约束名称。"""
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
    """相同的表、时点和正文仍须保留触发器执行次序及 SQL 模式，改变其一即可识别漂移。"""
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
