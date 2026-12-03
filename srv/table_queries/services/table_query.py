"""受控临时表格通过共享工作副本执行 SQL 查询，版本锁让编辑、计数和页码结果具有同一数据身份。"""

import asyncio
from hashlib import sha256
from logging import ERROR
from datetime import timedelta
from typing import Any

from django.db import DatabaseError

from srv.config.settings import Settings
from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.core.log import log
from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.resources.services import editor_choices

# 业务正文仍独立限制十MiB；传输为UUID、位置和JSON包装留空间，不能缩小既有草稿可查询范围。
TABLE_QUERY_BYTES = 64 * 1024 * 1024
TABLE_QUERY_BODY_LIMIT = TABLE_QUERY_BYTES + 4096
TABLE_QUERY_TTL = timedelta(minutes=30)
PACKED_DATASET = "DATASET_ROWS_PACKED"
DRAFT_DATASET = "DATASET_DRAFT_ROWS"
TABLE_QUERY_KINDS = {
    "DATASET_FIELDS",
    "DATASET_ROWS",
    "IMPORT_MAPPING",
    "MESSAGE_TABLE",
    "EDITOR_CHOICES",
    "FORM_ROWS",
    "V1_UNDECLARED_FIELDS",
}


def _search_value(kind: str, value: Any) -> str:
    """每种表格只匹配其明确声明的展示字段，客户端不能通过传入列名或表达式改变数据库查询结构。"""
    try:
        if kind == "FORM_ROWS":
            if (
                not isinstance(value, dict)
                or not isinstance(value.get("terms"), list)
                or set(value) - {"id", "index", "type", "terms"}
            ):
                raise ValueError
            values = value["terms"]
        elif kind == "V1_UNDECLARED_FIELDS":
            values = [value["name"]]
        elif kind == "DATASET_FIELDS":
            if not isinstance(value, list) or len(value) != 2:
                raise ValueError
            values = [value[0], value[1]["type"]]
        elif kind == "DATASET_ROWS":
            values = [value["row"]["key"]]
            if type(value["index"]) is not int or value["index"] < 0:
                raise ValueError
        elif kind == "IMPORT_MAPPING":
            values = [value["header"], value["field"], value["type"]]
        else:
            values = [cell["text"] for cell in value["cells"]]
        if not all(isinstance(item, str) for item in values):
            raise ValueError
        return "\n".join(values).lower()
    except (KeyError, TypeError, ValueError):
        raise Problem(
            400, "INVALID_REQUEST", "Table row does not match its declared kind"
        ) from None


def prepare_temporary_rows(
    kind: str, rows: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], int]:
    """只接纳有界可移植 JSON 和互不重复的稳定行标识，失败不会替换既有工作副本的部分内容。"""
    if kind not in TABLE_QUERY_KINDS or not isinstance(rows, list) or len(rows) > 500000:
        raise Problem(400, "INVALID_REQUEST", "Invalid temporary table kind or rows")
    try:
        size = len(canonical_bytes(rows))
    except (ValueError, TypeError, RecursionError):
        raise Problem(400, "INVALID_REQUEST", "Table rows must be portable JSON") from None
    if size > TABLE_QUERY_BYTES:
        raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
    if kind == "V1_UNDECLARED_FIELDS":
        if (
            len(rows) != 1
            or not isinstance(rows[0], dict)
            or set(rows[0]) != {"id", "value"}
            or rows[0]["id"] != "source"
        ):
            raise Problem(400, "INVALID_REQUEST", "Invalid private field projection")
        source = rows[0].get("value")
        if (
            not isinstance(source, dict)
            or set(source) != {"declared", "keys"}
            or any(
                not isinstance(names, list)
                or len(names) > 500000
                or any(not isinstance(name, str) for name in names)
                or len(set(names)) != len(names)
                for names in source.values()
            )
        ):
            raise Problem(400, "INVALID_REQUEST", "Invalid private field names")
        declared = set(source["declared"])
        rows = [
            {"id": sha256(name.encode()).hexdigest(), "value": {"name": name}}
            for name in source["keys"]
            if name not in declared
        ]
        size = max(size, len(canonical_bytes(rows)))
        if size > TABLE_QUERY_BYTES:
            raise Problem(413, "BODY_TOO_LARGE", "Field projection exceeds capacity")
    if kind == "EDITOR_CHOICES":
        return editor_choices.project(rows, size, TABLE_QUERY_BYTES)
    prepared, seen = [], set()
    for position, item in enumerate(rows):
        if not isinstance(item, dict) or set(item) != {"id", "value"}:
            raise Problem(400, "INVALID_REQUEST", "A table row requires id and value")
        identifier = item["id"]
        if not isinstance(identifier, str) or not 1 <= len(identifier) <= 160 or identifier in seen:
            raise Problem(400, "INVALID_REQUEST", "Table row identifiers must be unique")
        seen.add(identifier)
        search_text = _search_value(kind, item["value"])
        if len(search_text.encode("utf-8")) > 16777215:
            raise Problem(413, "BODY_TOO_LARGE", "Temporary row search text exceeds its size limit")
        prepared.append(
            {
                "row_id": identifier,
                "position": position,
                "value": item["value"],
                "search_text": search_text,
            }
        )
    if kind == "IMPORT_MAPPING":
        prepared.sort(key=lambda row: (bool(row["value"].get("_known")), row["position"]))
        for position, row in enumerate(prepared):
            row["position"] = position
    return prepared, size


def prepare_http_sample(
    binding: str,
    sample: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], int]:
    """登记预览字段名和不可逆范围指纹，不保存服务返回值。"""
    prepared = [{"row_id": "binding", "position": 0, "value": binding, "search_text": ""}]
    for index, row in enumerate(sample):
        prepared.append(
            {
                "row_id": str(index),
                "position": index + 1,
                "value": row,
                "search_text": "\n".join(row["fields"]).lower(),
            }
        )
    return prepared, len(canonical_bytes(prepared))


def pack_dataset_rows(
    kind: str, rows: list[dict[str, Any]], size: int
) -> tuple[str, list[dict[str, Any]]]:
    """中等字节量的大数据集一次写入快照，保留已校验的 ID、原值和搜索投影，避免逐条建索引阻塞首屏。"""
    if kind != "DATASET_ROWS" or len(rows) < 4096 or size > 16 * 1024 * 1024:
        return kind, rows
    return PACKED_DATASET, [
        {
            "row_id": "rows",
            "position": 0,
            "value": [[row["row_id"], row["value"], row["search_text"]] for row in rows],
            "search_text": "",
        }
    ]


def delete_table_query_values(alias: str, identifiers: list[str]) -> None:
    """在调用方已锁定的上下文范围内删除工作副本数据行。"""
    from srv.table_queries.models import TableQueryValueRow

    TableQueryValueRow.objects.using(alias).filter(query_id__in=identifiers).delete()


def cleanup_table_queries(alias: str, *, owner: str | None = None) -> int:
    """每批取得最多百条到期上下文行锁，跳过正在续期的上下文，并原子删除附属数据。"""
    from srv.table_queries.models import TableQueryContextRow

    expired = TableQueryContextRow.objects.using(alias).filter(expires_at__lte=now())
    if owner is not None:
        expired = expired.filter(user_id=owner)
    identifiers = list(
        expired.select_for_update(skip_locked=True)
        .order_by("expires_at", "business_id")
        .values_list("business_id", flat=True)[:100]
    )
    if identifiers:
        delete_table_query_values(alias, identifiers)
        expired.filter(business_id__in=identifiers).delete()
    return len(identifiers)


class TableQuerySweeper:
    """应用启动后持续回收已过期的临时上下文，关闭先停止调度再等待当前批次，避免后台任务使用已关闭的数据库连接池。"""

    def __init__(self, config: Settings):
        """各节点对到期上下文竞争行锁，各自回收取得的批次。"""
        self.alias = orm_alias(config)
        self._stop = asyncio.Event()
        self._scheduler: asyncio.Task[None] | None = None

    def is_running(self) -> bool:
        return self._scheduler is not None and not self._scheduler.done()

    def start(self) -> None:
        """启动或复用当前节点的定时回收器，查询到期本身仍由每次请求即时核验，不依赖定时器精度。"""
        if not self.is_running():
            self._stop.clear()
            self._scheduler = asyncio.create_task(self._schedule())

    async def _schedule(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=60)
            except TimeoutError:
                await self._tick()

    async def _tick(self) -> None:
        """单次只回收一百个已到期的临时上下文，数据库暂时不可用时仅记录异常类型，下一轮继续重试。"""
        try:
            await run_orm_transaction(
                self.alias, lambda: cleanup_table_queries(self.alias), read_committed=True
            )
        except DatabaseError as error:
            log(
                "_undef", "table_query.cleanup_failed", level=ERROR, error_type=type(error).__name__
            )

    async def close(self) -> None:
        """停止调度后等待已经开始的批次结束，确保数据库连接池可由现有应用关闭流程安全释放。"""
        self._stop.set()
        if self._scheduler is not None:
            await self._scheduler
