"""受控临时表格通过共享工作副本执行 SQL 查询，版本锁让编辑、计数和页码结果具有同一数据身份。"""

import asyncio
from hashlib import sha256
from logging import ERROR
from datetime import timedelta
from collections.abc import Sequence
from typing import Any
from uuid import uuid4

from sqlalchemy import (
    JSON,
    Integer,
    String,
    Text,
    column,
    cast as sql_cast,
    literal,
    delete,
    func,
    insert,
    literal_column,
    select,
    true,
)
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from ..audit_writes import audited_insert_select
from ..auth.authorization import WorkspaceScope
from ..contracts import canonical_bytes
from ..db import Database, Resource, ResourceDraft, User
from ..log import log
from ..pagination import Page
from ..service import Problem, now, stamp
from ..table_queries import TableQuery, TableQueryRow
from . import editor_choices
from .workspace import WorkspaceRepository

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


async def _delete_query_rows(session: AsyncSession, identifiers: Sequence[str]) -> None:
    """调用者已锁定上下文，在同一事务中删除其记录。"""
    await session.execute(delete(TableQueryRow).where(TableQueryRow.query_id.in_(identifiers)))


async def cleanup_table_queries(session: AsyncSession, *, owner: str | None = None) -> int:
    """每批在上下文锁内删除到期记录和上下文，跳过其他事务正在续期或删除的记录。"""
    cutoff = now()
    query = select(TableQuery.id).where(TableQuery.expires_at <= cutoff)
    if owner is not None:
        query = query.where(TableQuery.user_id == owner)
    identifiers = list(
        (
            await session.scalars(
                query.order_by(TableQuery.expires_at, TableQuery.id)
                .limit(100)
                .with_for_update(skip_locked=True)
            )
        ).all()
    )
    if not identifiers:
        return 0
    await _delete_query_rows(session, identifiers)
    await session.execute(delete(TableQuery).where(TableQuery.id.in_(identifiers)))
    return len(identifiers)


class TableQueryService:
    """所有操作重新核验当前员工及工作区授权，上下文不会成为读取他人或原工作区数据的授权凭据。"""

    def __init__(self, session: AsyncSession, user: User, scope: WorkspaceScope):
        """业务服务只接收已认证主体及结构化工作区，不接收任意数据库列、服务地址或可执行查询。"""
        self.session, self.user, self.scope = session, user, scope

    async def _authorize(self) -> None:
        """临时查询不要求资源写入权，但每次操作都重新检查员工停用状态、工作区活动成员关系及当前可读权限，
        不能复用创建时授权。
        """
        await WorkspaceRepository(self.session, self.scope).authorize(self.user)

    async def _context(self, identifier: str, *, renew: bool = True) -> TableQuery:
        """同一私有上下文的读写共用数据库行锁，计数与取页期间内容不能被其他服务节点替换或删除。"""
        await self._authorize()
        context = await self.session.scalar(
            select(TableQuery)
            .where(
                TableQuery.id == identifier,
                TableQuery.user_id == self.user.id,
                TableQuery.workspace_id == self.scope.workspace_id,
            )
            .with_for_update()
        )
        if context is None:
            raise Problem(404, "TABLE_QUERY_NOT_FOUND", "Temporary table is unavailable")
        if context.expires_at <= now():
            raise Problem(410, "TABLE_QUERY_EXPIRED", "Temporary table has expired")
        if renew:
            context.expires_at = now() + TABLE_QUERY_TTL
        return context

    @staticmethod
    def metadata(context: TableQuery) -> dict[str, Any]:
        """创建或替换工作副本只响应上下文身份、修订号和续期时间，不返回完整行集合，后续数据必须按该修订逐页查询。"""
        return {
            "id": context.id,
            "revision": context.revision,
            "expiresAt": stamp(context.expires_at),
        }

    async def _quota(self, size: int, *, replacing: str | None = None) -> None:
        """每个员工的上下文容量共用账号行锁，跨节点同时创建也不能绕过活跃数量与总字节限制。"""
        await self.session.scalar(select(User.id).where(User.id == self.user.id).with_for_update())
        query = select(func.count(), func.coalesce(func.sum(TableQuery.byte_count), 0)).where(
            TableQuery.user_id == self.user.id,
            TableQuery.expires_at > now(),
        )
        if replacing:
            query = query.where(TableQuery.id != replacing)
        count, used = (await self.session.execute(query)).one()
        if count >= 32 or used + size > 128 * 1024 * 1024:
            raise Problem(429, "TABLE_QUERY_LIMIT", "Temporary table capacity has been reached")

    async def _store(self, identifier: str, rows: list[dict[str, Any]]) -> None:
        """按有界批次写入临时记录，整次替换保持在同一事务和上下文锁中，其他查询不会观察到只写入一部分的新版本。"""
        for start in range(0, len(rows), 500):
            await self.session.execute(
                insert(TableQueryRow),
                [{"query_id": identifier, **row} for row in rows[start : start + 500]],
            )

    async def create(self, kind: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
        """创建私有临时查询并记录初始版本，不创建资源、不保存草稿，也不触发任何发布或运行操作。"""
        await self._authorize()
        prepared, size = prepare_temporary_rows(kind, rows)
        return await self._register(kind, prepared, size)

    async def create_from_draft(self, resource_id: str, revision: int) -> dict[str, Any]:
        """在授权与修订锁内直接复制已保存行，形成独立快照，不改草稿也不等待浏览器回传正文。"""
        await self._authorize()
        payload = func.json_extract(ResourceDraft.document_json, "$.document.source.rows")
        draft = (
            await self.session.execute(
                select(
                    ResourceDraft.revision,
                    Resource.kind,
                    func.json_unquote(
                        func.json_extract(ResourceDraft.document_json, "$.document.source.kind")
                    ),
                    func.json_type(payload),
                    func.octet_length(payload),
                    func.json_length(payload),
                )
                .join(
                    Resource,
                    (Resource.id == ResourceDraft.resource_id)
                    & (Resource.workspace_id == ResourceDraft.workspace_id),
                )
                .where(
                    ResourceDraft.workspace_id == self.scope.workspace_id,
                    ResourceDraft.resource_id == resource_id,
                )
                .with_for_update()
            )
        ).one_or_none()
        if draft is None:
            raise Problem(404, "DRAFT_NOT_FOUND", "Draft not found")
        if draft[0] != revision:
            raise Problem(409, "STALE_REVISION", "Draft revision changed")
        if draft[1:4] != ("DATASET", "STATIC", "ARRAY"):
            raise Problem(400, "INVALID_TABLE_SOURCE", "A saved static dataset draft is required")
        if int(draft[5]) > 500000:
            raise Problem(400, "INVALID_REQUEST", "Invalid temporary table kind or rows")
        size = int(draft[4])
        if size > TABLE_QUERY_BYTES:
            raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
        await cleanup_table_queries(self.session, owner=self.user.id)
        await self._quota(size)
        context = TableQuery(
            id=str(uuid4()),
            user_id=self.user.id,
            workspace_id=self.scope.workspace_id,
            kind=DRAFT_DATASET,
            revision=1,
            byte_count=size,
            expires_at=now() + TABLE_QUERY_TTL,
        )
        self.session.add(context)
        await self.session.flush()
        await self.session.execute(
            audited_insert_select(
                insert(TableQueryRow),
                ["query_id", "row_id", "position", "value", "search_text"],
                select(
                    literal(context.id), literal("rows"), literal(0), payload, literal("")
                ).where(
                    ResourceDraft.workspace_id == self.scope.workspace_id,
                    ResourceDraft.resource_id == resource_id,
                    ResourceDraft.revision == revision,
                ),
            )
        )
        return self.metadata(context)

    async def register_sample(self, binding: str, sample: list[dict[str, Any]]) -> dict[str, Any]:
        """样本仅登记首次出站返回的前十行字段名，另存不可逆的范围摘要以区分资源、草稿和预览参数。"""
        await self._authorize()
        prepared, size = prepare_http_sample(binding, sample)
        return await self._register("HTTP_SAMPLE", prepared, size)

    async def _register(
        self, kind: str, prepared: list[dict[str, Any]], size: int
    ) -> dict[str, Any]:
        """所有工作副本与脱敏样本均进入同一账号配额，在同一事务中登记截止时间、字节数和有序记录。"""
        if size > TABLE_QUERY_BYTES:
            raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
        await cleanup_table_queries(self.session, owner=self.user.id)
        await self._quota(size)
        kind, prepared = pack_dataset_rows(kind, prepared, size)
        context = TableQuery(
            id=str(uuid4()),
            user_id=self.user.id,
            workspace_id=self.scope.workspace_id,
            kind=kind,
            revision=1,
            byte_count=size,
            expires_at=now() + TABLE_QUERY_TTL,
        )
        self.session.add(context)
        await self.session.flush()
        await self._store(context.id, prepared)
        return self.metadata(context)

    async def query(
        self,
        identifier: str,
        revision: int,
        page: Page,
        *,
        field: str | None = None,
        index: int | None = None,
        exact: str | None = None,
        sample_binding: str | None = None,
        row_type: str | None = None,
    ) -> dict[str, Any]:
        """搜索作用于工作副本的全部行，SQL 在排序和页码定位前执行匹配，响应保留稳定行标识。"""
        context = await self._context(identifier)
        if revision != context.revision:
            raise Problem(409, "STALE_TABLE_QUERY", "Temporary table revision changed")
        if context.kind in {PACKED_DATASET, DRAFT_DATASET}:
            saved_rows = context.kind == DRAFT_DATASET
            if sample_binding is not None:
                raise Problem(404, "TABLE_QUERY_NOT_FOUND", "Temporary sample is unavailable")
            if field is not None or index is not None or exact is not None:
                raise Problem(400, "INVALID_FILTER", "Choice filters require an editor context")
            if row_type is not None:
                raise Problem(
                    400,
                    "INVALID_FILTER",
                    "Row type requires a form-row context and 1–64 characters",
                )
            source = TableQueryRow.__table__.alias("snapshot")
            bounds = (source.c.query_id == context.id, source.c.row_id == "rows")
            payload: ColumnElement[Any] = source.c.value
            total = None
            offset = 0
            if not page.q:
                total = int(
                    await self.session.scalar(select(func.json_length(payload)).where(*bounds)) or 0
                )
                offset = (page.page - 1) * page.size
                if offset >= total:
                    return {**page.result([], total), "revision": context.revision}
                payload = func.json_extract(payload, f"$[{offset} to {offset + page.size - 1}]")
            # 所有 SQL 路径及类型固定在服务端；快照行由数据库展开、搜索、排序和分页，不能在 Python 或前端切片。
            columns = (
                "'$[*]' COLUMNS(position FOR ORDINALITY, value JSON PATH '$', search_text MEDIUMTEXT PATH '$.key')"
                if saved_rows
                else (
                    "'$[*]' COLUMNS(position FOR ORDINALITY, row_id VARCHAR(160) "
                    "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PATH '$[0]', "
                    "value JSON PATH '$[1]', search_text MEDIUMTEXT PATH '$[2]')"
                )
            )
            packed = func.JSON_TABLE(payload, literal_column(columns)).table_valued(
                column("position", Integer),
                column("row_id", String(160)),
                column("value", JSON),
                column("search_text", Text),
            )
            position = packed.c.position + offset - 1
            identifier_column = sql_cast(position, String(160)) if saved_rows else packed.c.row_id
            value_column: ColumnElement[Any] = (
                func.json_object("row", packed.c.value, "index", position)
                if saved_rows
                else packed.c.value
            )
            if saved_rows:
                value_column = sql_cast(value_column, JSON)
            query = (
                select(identifier_column, value_column)
                .select_from(source.join(packed, true()))
                .where(*bounds)
                .order_by(packed.c.position)
            )
            if total is None:
                rows, total = await page.rows(self.session, query, packed.c.search_text)
            else:
                rows = (await self.session.execute(query)).tuples().all()
            return {
                **page.result(
                    [{"id": identifier, "value": value} for identifier, value in rows], total
                ),
                "revision": context.revision,
            }
        query = (
            select(TableQueryRow)
            .where(TableQueryRow.query_id == context.id)
            .order_by(TableQueryRow.position)
        )
        if context.kind == "HTTP_SAMPLE" or sample_binding is not None:
            if (
                context.kind != "HTTP_SAMPLE"
                or sample_binding is None
                or sample_binding
                != await self.session.scalar(
                    select(TableQueryRow.value).where(
                        TableQueryRow.query_id == identifier, TableQueryRow.row_id == "binding"
                    )
                )
            ):
                raise Problem(404, "TABLE_QUERY_NOT_FOUND", "Temporary sample is unavailable")
            query = query.where(TableQueryRow.row_id != "binding")
        editor = context.kind == "EDITOR_CHOICES"
        if editor:
            query = editor_choices.scoped(query, field, index, exact)
            if index is not None:
                step_count = await self.session.scalar(
                    select(TableQueryRow.value).where(
                        TableQueryRow.query_id == context.id,
                        TableQueryRow.row_id == "editor",
                    )
                )
                if type(step_count) is not int or index >= step_count:
                    raise Problem(
                        400, "INVALID_FILTER", "Step index is outside the editor revision"
                    )
        elif field is not None or index is not None or exact is not None:
            raise Problem(400, "INVALID_FILTER", "Choice filters require an editor context")
        if row_type is not None:
            if context.kind != "FORM_ROWS" or not row_type or len(row_type) > 64:
                raise Problem(
                    400,
                    "INVALID_FILTER",
                    "Row type requires a form-row context and 1–64 characters",
                )
            query = query.where(TableQueryRow.value["type"].as_string() == row_type)
        rows, total = await page.rows(self.session, query, TableQueryRow.search_text)
        return {
            **page.result(
                [
                    {"id": row.row_id, "value": row.value[2] if editor else row.value}
                    for (row,) in rows
                ],
                total,
            ),
            "revision": context.revision,
        }

    async def replace(
        self, identifier: str, revision: int, rows: list[dict[str, Any]]
    ) -> dict[str, Any]:
        """替换要求精确修订号并原子推进版本，过期编辑不能覆盖新工作副本，永久草稿仍由显式保存提交。"""
        context = await self._context(identifier)
        if context.revision != revision:
            raise Problem(409, "STALE_TABLE_QUERY", "Temporary table revision changed")
        kind = "DATASET_ROWS" if context.kind in {PACKED_DATASET, DRAFT_DATASET} else context.kind
        prepared, size = prepare_temporary_rows(kind, rows)
        await self._quota(size, replacing=context.id)
        kind, prepared = pack_dataset_rows(kind, prepared, size)
        await _delete_query_rows(self.session, [context.id])
        await self._store(context.id, prepared)
        context.kind = kind
        context.byte_count, context.revision = size, context.revision + 1
        return self.metadata(context)

    async def close(self, identifier: str) -> None:
        """主动关闭先核验归属再删除工作副本及其记录，资源草稿和已发布版本不会随临时会话关闭而改变。"""
        context = await self._context(identifier, renew=False)
        await _delete_query_rows(self.session, [context.id])
        await self.session.delete(context)


class TableQuerySweeper:
    """应用启动后持续回收已过期的临时上下文，关闭先停止调度再等待当前批次，避免后台任务使用已关闭的数据库连接池。"""

    def __init__(self, db: "Database"):
        """各节点对到期上下文竞争行锁，各自回收取得的批次。"""
        self.db = db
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
            async with self.db.sessions.begin() as session:
                await cleanup_table_queries(session)
        except SQLAlchemyError as error:
            log(
                "_undef", "table_query.cleanup_failed", level=ERROR, error_type=type(error).__name__
            )

    async def close(self) -> None:
        """停止调度后等待已经开始的批次结束，确保数据库连接池可由现有应用关闭流程安全释放。"""
        self._stop.set()
        if self._scheduler is not None:
            await self._scheduler
