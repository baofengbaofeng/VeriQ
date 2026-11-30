"""共享员工查询的 MCP 绑定，按工作区授权和公开字段约束目录扩展。"""

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..contracts import MAX_SAFE_INTEGER, _schema
from ..pagination import Page
from ..services.mcp_operations import BusinessOperation, EmployeeCall, ExecuteOperation, JsonObject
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
    """从验证后的工具参数构造与 REST 一致的分页。"""
    return Page(args.get("page", 1), args.get("size", 25), args.get("q", "").strip())


def object_schema(fields: JsonObject, required: tuple[str, ...] = ()) -> JsonObject:
    """用显式键创建业务操作的 JSON Schema。"""
    return {
        "type": "object",
        "properties": fields,
        "required": list(required),
        "additionalProperties": False,
    }


async def _authorize_workspace(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> None:
    """每个查询重新核对目标工作区和当前员工查看权限。"""
    await WorkspaceRepository(session, WorkspaceScope(args["workspaceId"])).authorize(call.user)


def query_operation(
    operation_id: str,
    execute: ExecuteOperation,
    *,
    inputs: JsonObject,
    required: tuple[str, ...],
    outputs: JsonObject,
    items: bool = False,
) -> BusinessOperation:
    """为现有工作区查询声明可收紧的输出范围和受权执行函数。"""
    schema = (
        object_schema(
            {
                "items": {"type": "array", "items": object_schema(outputs)},
                "page": INTEGER,
                "size": INTEGER,
                "total": {"type": "integer", "minimum": 0},
            },
            ("items", "page", "size", "total"),
        )
        if items
        else object_schema(outputs)
    )
    return BusinessOperation(
        operation_id=operation_id,
        effect="query",
        input_schema=object_schema({**WORKSPACE, **inputs}, ("workspaceId", *required)),
        output_schema=schema,
        allowed_output_fields=frozenset(schema["properties"]),
        allowed_item_fields=frozenset(outputs) if items else frozenset(),
        authorize=_authorize_workspace,
        execute=execute,
        mcp_eligible=True,
    )
