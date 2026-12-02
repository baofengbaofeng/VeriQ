"""将编辑器工作副本转成带步骤范围的不可变选项，读取时数据库据此筛选并计算匹配总数。"""

from hashlib import sha256
from typing import Any

from sqlalchemy import Select, func

from ..contracts import canonical_bytes
from ..service import Problem
from ..table_queries import TableQueryRow

FIELDS = {
    "parameters",
    "bindings",
    "checkpoints",
    "pages",
    "afterPages",
    "network",
    "requests",
    "responses",
    "sources",
}


def project(
    rows: list[dict[str, Any]], raw_size: int, capacity: int
) -> tuple[list[dict[str, Any]], int]:
    """从原始声明和步骤按编辑顺序登记候选；重复页面仅存首次声明位置，步骤内的网络来源独立去重。"""
    invalid = Problem(400, "INVALID_REQUEST", "Invalid editor choice source")
    if len(rows) != 1 or not isinstance(rows[0], dict) or rows[0].get("id") != "editor":
        raise invalid
    source = rows[0].get("value")
    if not isinstance(source, dict):
        raise invalid
    parameters = {}
    if set(source) == {"parameters"}:
        if not isinstance(source["parameters"], dict):
            raise invalid
        parameters = source["parameters"]
        source = {"fields": {}, "variables": {}, "steps": []}
    if set(source) != {"fields", "variables", "steps"}:
        raise invalid
    if not isinstance(source["steps"], list):
        raise invalid
    prepared: list[dict[str, Any]] = []
    seen: set[tuple[str, int, str]] = set()
    size = 0

    def add(category: str, index: int, label: Any) -> None:
        nonlocal size
        if not isinstance(label, str) or not label:
            return
        key = (category, -1 if category in {"page", "checkpoints"} else index, label)
        if key in seen:
            return
        seen.add(key)
        encoded = canonical_bytes([category, index, label])
        term = label.lower()
        size += len(encoded) + len(term.encode()) + 64
        if size > capacity or len(prepared) >= 500000 or len(term.encode()) > 16777215:
            raise Problem(413, "BODY_TOO_LARGE", "Temporary editor choices exceed capacity")
        prepared.append(
            {
                "row_id": sha256(canonical_bytes(list(key))).hexdigest(),
                "position": len(prepared),
                "value": [category, index, label],
                "search_text": term,
            }
        )

    for parameter in parameters:
        add("parameters", -1, parameter)
    for source_key, prefix in (("fields", "data"), ("variables", "vars")):
        declarations = source[source_key]
        if not isinstance(declarations, dict):
            raise invalid
        for name in declarations:
            add("bindings", -1, "{{" + prefix + "." + name + "}}")
    for index, step in enumerate(source["steps"]):
        if not isinstance(step, dict) or not isinstance(step.get("observers", []), list):
            raise invalid
        add("checkpoints", index, step.get("id"))
        for observer in step.get("observers", []):
            if not isinstance(observer, dict):
                raise invalid
            if observer.get("kind") == "newPage":
                add("page", index, observer.get("pageKey"))
            elif "kind" not in observer and isinstance(observer.get("id"), str) and observer["id"]:
                add("network", index, observer["id"])
                add("requests", index, "request:" + observer["id"])
                add("responses", index, "response:" + observer["id"])
    # 步骤可以暂时没有标识或重复命名，修订的边界必须来自原始数组长度，不能根据候选名称推算。
    prepared.append(
        {
            "row_id": "editor",
            "position": len(prepared),
            "value": len(source["steps"]),
            "search_text": "",
        }
    )
    return prepared, max(raw_size, size)


def scoped(
    query: Select[Any], field: str | None, index: int | None, exact: str | None
) -> Select[Any]:
    """所有条件由声明的字段映射到固定 JSON 路径，按已授权修订的步骤顺序限定来源后进行搜索计数。"""
    categories, comparison = scope_filters(field, index)
    category = TableQueryRow.value[0].as_string()
    position = TableQueryRow.value[1].as_integer()
    query = query.where(category.in_(categories))
    if index is not None:
        match comparison:
            case "lt":
                query = query.where(position < index)
            case "lte":
                query = query.where(position <= index)
            case _:
                query = query.where(position == index)
    if exact is not None:
        query = query.where(func.binary(TableQueryRow.value[2].as_string()) == exact.encode())
    return query


def scope_filters(field: str | None, index: int | None) -> tuple[tuple[str, ...], str]:
    """共享编辑器的来源分类和步骤范围，查询后端各自将其映射到固定存储列。"""
    if (
        field is None
        or field not in FIELDS
        or ((field in {"bindings", "checkpoints", "parameters"}) != (index is None))
    ):
        raise Problem(400, "INVALID_FILTER", "Invalid editor choice scope")
    if field == "pages":
        return ("page",), "lt"
    if field == "afterPages":
        return ("page",), "lte"
    if field == "sources":
        return ("requests", "responses"), "exact"
    return (field,), "exact"
