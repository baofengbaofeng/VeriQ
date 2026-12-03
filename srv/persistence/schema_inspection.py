"""批量读取当前 MySQL 库中的物理定义，计算排除运行状态的表签名，并保留派生关系触发器的定义和执行环境。"""

from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from typing import Any, Protocol

# 查询仅选择影响物理定义的元数据，使实际行数、索引估算、当前自增序列和触发器创建时间不改变签名。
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
    """为批量结构检查声明读取全部结果的最小游标接口，让检查始终沿用调用方已打开的数据库连接。"""

    def execute(self, query: str) -> Any:
        """在调用方持有的数据库会话中提交元数据查询，使安装锁、当前数据库和会话检查项沿用相同连接。"""
        ...

    def fetchall(self) -> Any:
        """从当前结果集一次读取全部物理定义记录，交由上层按表和对象分组，再按稳定编码生成结构签名。"""
        ...


@dataclass(frozen=True, order=True)
class SchemaViolation:
    """仅记录结构所在的表、规则号和字段或对象名，供诊断定位且避免采集业务值及登录信息。"""

    table: str
    rule: int
    column: str


def _fingerprint(definition: object) -> str:
    """统一以稳定且紧凑的 ASCII JSON 编码表与触发器定义，使指纹与数据库连接身份无关。"""
    encoded = json.dumps(definition, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return sha256(encoded.encode("ascii")).hexdigest()


def read_signatures(cursor: SchemaCursor) -> dict[str, str]:
    """在当前数据库会话中批量读取表、列、索引及约束，对每个对象按名称归并并使用稳定的 JSON 编码签名。"""
    shapes: dict[str, dict[str, dict[str, list[list[Any]]]]] = defaultdict(
        lambda: {kind: {} for kind in _SHAPE_QUERIES}
    )
    for kind, sql in _SHAPE_QUERIES.items():
        cursor.execute(sql)
        for table, name, *values in cursor.fetchall():
            shapes[table][kind].setdefault(name, []).append(values)
    return {table: _fingerprint(shape) for table, shape in shapes.items()}


def read_trigger_signatures(cursor: SchemaCursor) -> dict[str, tuple[str, str]]:
    """按触发器名返回所属表与定义签名，同时保留原语句、触发时点、相对执行次序、字符集与建表 SQL 模式。"""
    cursor.execute(_TRIGGERS)
    return {
        name: (definition[0], _fingerprint(definition)) for name, *definition in cursor.fetchall()
    }
