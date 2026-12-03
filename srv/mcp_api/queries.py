"""共享 MCP 员工查询的工作区授权、分页参数和输出字段约束，供各业务目录绑定现有查询入口。"""

from collections.abc import Callable
from typing import TYPE_CHECKING

from srv.core.contracts import MAX_SAFE_INTEGER, _schema
from srv.transport.pagination import Page
from srv.mcp_api.operations import JsonObject, OrmReadOperation

if TYPE_CHECKING:
    from srv.workspaces.models import WorkspaceRow

type WorkspaceReadOperation = Callable[[str, str, WorkspaceRow, JsonObject], JsonObject]

IDENTIFIER = _schema()["$defs"]["Id"]
KEY = _schema()["$defs"]["Key"]
INTEGER = {"type": "integer", "minimum": 1, "maximum": MAX_SAFE_INTEGER}
PAGE_FIELDS = {
    "page": {**INTEGER, "default": 1},
    "size": {**INTEGER, "maximum": 100, "default": 25},
    "q": {"type": "string", "maxLength": 254},
}
WORKSPACE = {"workspaceId": IDENTIFIER}


def page_args(args: JsonObject) -> Page:
    """使用与 REST 一致的默认页码和每页数量，将搜索词去除首尾空白后交给共用的后端分页对象。"""
    return Page(args.get("page", 1), args.get("size", 25), args.get("q", "").strip())


def object_schema(fields: JsonObject, required: tuple[str, ...] = ()) -> JsonObject:
    """由领域调用方显式声明对象的允许字段与必填键，并关闭额外属性，使派生契约能够继续收紧字段范围。"""
    return {
        "type": "object",
        "properties": fields,
        "required": list(required),
        "additionalProperties": False,
    }


def orm_query_operation(
    operation_id: str,
    read: WorkspaceReadOperation,
    *,
    inputs: JsonObject,
    required: tuple[str, ...] = (),
    outputs: JsonObject,
    paginated: bool = False,
) -> OrmReadOperation:
    """为原生查询复用工作区与分页契约，在同一 Django 事务内复核员工成员权限后执行领域读取。"""

    def execute(alias: str, employee_id: str, args: JsonObject) -> JsonObject:
        from srv.workspaces.services.access_orm import authorize_workspace_member

        workspace = authorize_workspace_member(alias, employee_id, args["workspaceId"])
        return read(alias, employee_id, workspace, args)

    output_schema = _page_schema(outputs) if paginated else object_schema(outputs)
    return OrmReadOperation(
        operation_id=operation_id,
        input_schema=object_schema({**WORKSPACE, **inputs}, ("workspaceId", *required)),
        output_schema=output_schema,
        allowed_output_fields=frozenset(output_schema["properties"]),
        allowed_item_fields=frozenset(outputs) if paginated else frozenset(),
        read=execute,
        mcp_eligible=True,
    )


def _page_schema(outputs: JsonObject) -> JsonObject:
    return object_schema(
        {
            "items": {"type": "array", "items": object_schema(outputs)},
            "page": INTEGER,
            "size": INTEGER,
            "total": {"type": "integer", "minimum": 0},
        },
        ("items", "page", "size", "total"),
    )
