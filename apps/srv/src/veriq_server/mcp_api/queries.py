"""共享 MCP 员工查询的工作区授权、分页参数和输出字段约束，供各业务目录绑定现有查询入口。"""

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..contracts import MAX_SAFE_INTEGER, _schema
from ..db import User
from ..pagination import Page
from ..services.mcp_operations import BusinessOperation, ExecuteOperation, JsonObject
from ..services.workspace import WorkspaceRepository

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


async def _authorize_workspace(session: AsyncSession, user: User, args: JsonObject) -> None:
    """在当前数据库事务内按目标工作区重查员工成员资格，使调用时的权限与实际查询使用同一会话。"""
    await WorkspaceRepository(session, WorkspaceScope(args["workspaceId"])).authorize(user)


def query_operation(
    operation_id: str,
    execute: ExecuteOperation,
    *,
    inputs: JsonObject,
    required: tuple[str, ...],
    outputs: JsonObject,
) -> BusinessOperation:
    """为工作区读取绑定授权逻辑、参数校验与执行函数，并将单个结果对象的全部可选字段交给清单进一步收紧。"""
    return _bind_query(
        operation_id,
        execute,
        object_schema({**WORKSPACE, **inputs}, ("workspaceId", *required)),
        object_schema(outputs),
    )


def paginated_query_operation(
    operation_id: str,
    execute: ExecuteOperation,
    *,
    inputs: JsonObject,
    required: tuple[str, ...] = (),
    outputs: JsonObject,
) -> BusinessOperation:
    """为后端分页查询声明当前页、总数和行字段，清单投影可分别选择分页信封字段与每一行公开的内容。"""
    pagination = object_schema(
        {
            "items": {"type": "array", "items": object_schema(outputs)},
            "page": INTEGER,
            "size": INTEGER,
            "total": {"type": "integer", "minimum": 0},
        },
        ("items", "page", "size", "total"),
    )
    return _bind_query(
        operation_id,
        execute,
        object_schema({**WORKSPACE, **inputs}, ("workspaceId", *required)),
        pagination,
        frozenset(outputs),
    )


def _bind_query(
    operation_id: str,
    execute: ExecuteOperation,
    input_schema: JsonObject,
    output_schema: JsonObject,
    item_fields: frozenset[str] = frozenset(),
) -> BusinessOperation:
    return BusinessOperation(
        operation_id=operation_id,
        effect="query",
        input_schema=input_schema,
        output_schema=output_schema,
        allowed_output_fields=frozenset(output_schema["properties"]),
        allowed_item_fields=item_fields,
        authorize=_authorize_workspace,
        execute=execute,
        mcp_eligible=True,
    )
