"""集合查询在当前授权范围和一致性快照中执行搜索、稳定排序、计数和页码定位，响应总量不会包含被排除的主体或条件。"""

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from sqlalchemy import Select, String, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .contracts import validate_schema
from .service import Problem


class QueryArguments(Protocol):
    """允许 Django 和旧传输按原样读取同一组重复和精确查询参数，业务校验共用。"""

    def get_query_arguments(self, name: str, strip: bool = True) -> list[str]: ...


def argument(handler: QueryArguments, name: str) -> str | None:
    """所有单值查询条件都拒绝重复参数，读取原始文本供业务校验，避免不同客户端或代理对相同请求产生不同解释。"""
    values = handler.get_query_arguments(name, strip=False)
    if len(values) > 1:
        raise Problem(400, "INVALID_FILTER", f"{name} must appear only once")
    return values[0] if values else None


def identifier_filter(handler: QueryArguments, name: str) -> str | None:
    """可选 UUID 沿用持久化实体的 Id 契约；允许缺省，显式空值、重复或带空白的值统一拒绝。"""
    value = argument(handler, name)
    if value is not None and validate_schema("Id", value):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name}")
    return value


def text_filter(
    handler: QueryArguments,
    name: str,
    *,
    key: bool = False,
    secret: bool = False,
    maximum: int = 160,
) -> str | None:
    """精确文本条件保持原值并拒绝重复、空值和超长输入；资源键和密钥引用沿用各自写入语法。"""
    value = argument(handler, name)
    if value is not None and (
        not value
        or len(value) > maximum
        or (key and bool(validate_schema("Key", value)))
        or (secret and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]{0,159}", value) is None)
    ):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name}")
    return value


def enums(
    handler: QueryArguments, name: str, choices: set[str], *, multiple: bool = False
) -> list[str]:
    """枚举条件在进入数据库前验证，逗号多选仅开放给明确声明支持多选的条件，非法字面量不能被静默忽略。"""
    raw = argument(handler, name)
    if raw is None:
        return []
    values = raw.split(",") if multiple else [raw]
    if any(value not in choices for value in values):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name} filter")
    return values


@dataclass(frozen=True)
class Page:
    """保存已经校验的页码、容量和搜索条件，数据库计数与结果使用请求专用的可重复读事务，跨请求仍可观察新提交数据。"""

    page: int = 1
    size: int = 25
    q: str = ""

    @classmethod
    def read(cls, handler: QueryArguments) -> "Page":
        """默认读取第一页二十五条，拒绝旧游标、重复参数和含符号空白或小数的页码，每页数量不得超过一百条。"""
        if any(
            handler.get_query_arguments(key, strip=False) for key in ("limit", "cursor", "after")
        ):
            raise Problem(400, "INVALID_PAGE", "Use page and size for list queries")
        numbers = []
        for name, default in (("page", "1"), ("size", "25")):
            value = argument(handler, name)
            value = default if value is None else value
            if not value.isascii() or not value.isdecimal() or len(value) > 16:
                raise Problem(400, "INVALID_PAGE", f"{name} must be a positive integer")
            number = int(value)
            if number < 1 or (name == "size" and number > 100) or number > 9007199254740991:
                raise Problem(400, "INVALID_PAGE", f"{name} is outside the supported range")
            numbers.append(number)
        term = argument(handler, "q") or ""
        if len(term) > 254:
            raise Problem(400, "INVALID_FILTER", "Search query is limited to 254 characters")
        return cls(numbers[0], numbers[1], term.strip())

    async def rows[T: tuple[Any, ...]](
        self, session: AsyncSession, query: Select[T], *search: Any
    ) -> tuple[Sequence[T], int]:
        """从完全相同的已授权查询计数并直接取指定页，越界请求返回真实匹配总数和空记录，无需读取此前各页。"""
        if self.q and search:
            query = query.where(
                or_(
                    *(
                        func.lower(cast(field, String)).contains(self.q.lower(), autoescape=True)
                        for field in search
                    )
                )
            )
        total = (
            await session.scalar(select(func.count()).select_from(query.order_by(None).subquery()))
        ) or 0
        offset = (self.page - 1) * self.size
        if offset >= total:
            return [], total
        rows = await session.execute(query.offset(offset).limit(self.size))
        return rows.tuples().all(), total

    def result(self, items: list[Any], total: int) -> dict[str, Any]:
        """组装当前条件下的分页元数据，越界请求保留原页码和真实匹配总数，空集合总页数为零而非虚构一个匹配页。"""
        return {
            "items": items,
            "page": self.page,
            "size": self.size,
            "total": total,
            "totalPages": (total + self.size - 1) // self.size,
        }


def boolean_filter(handler: QueryArguments, name: str) -> bool | None:
    """读取可选布尔查询参数；缺省为 None，遇到非法字面量时抛出 INVALID_FILTER。"""
    value = argument(handler, name)
    if value is None:
        return None
    if value not in {"true", "false"}:
        raise Problem(400, "INVALID_FILTER", f"{name} must be true or false")
    return value == "true"
