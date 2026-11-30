"""工作区发现复用 REST 的员工成员查询与分页契约，让调用方可以取得后续工具请求所需的工作区标识。"""

from sqlalchemy.ext.asyncio import AsyncSession

from ..db import User
from ..pagination import Page
from ..service import Problem
from ..services.mcp_operations import BusinessOperation, EmployeeCall, JsonObject
from ..services.workspace import list_workspaces
from ..validation import api_document


async def _authorize_employee(_session: AsyncSession, user: User, _args: JsonObject) -> None:
    """先拒绝停用员工调用工作区发现工具，启用员工能看到的条目仍由共享查询中的当前成员资格决定。"""
    if user.disabled:
        raise Problem(403, "WORKSPACE_FORBIDDEN", "Active employee required")


async def _list(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> JsonObject:
    """按当前员工的成员关系查询工作区，用同样的页码、搜索和归档条件分页，员工标识由已验证身份提供。"""
    page = Page(args.get("page", 1), args.get("size", 25), args.get("q", "").strip())
    return await list_workspaces(session, call.user, page, archived=args.get("archived"))


def workspace_operation() -> BusinessOperation:
    """从现有 OpenAPI 复用页码、搜索和归档约束，输出只选择可公开的 DTO 字段。"""
    api = api_document()
    query = api["paths"]["/api/v1/workspaces"]["get"]
    inputs = {"page", "size", "q", "archived"}
    output = {"items", "page", "size", "total"}
    workspace = api["components"]["schemas"]["WorkspaceDTO"]
    allowed_fields = {"id", "key", "name", "role", "archived"}
    row: JsonObject = {
        "type": "object",
        "properties": {
            key: workspace["properties"][key]
            for key in workspace["properties"]
            if key in allowed_fields
        },
        "required": [key for key in workspace["required"] if key in allowed_fields],
    }
    # 员工工作区 ID 由现有服务生成。移除 OpenAPI 文档内部引用，客户端仅接收独立 JSON Schema。
    row["properties"]["id"] = {"type": "string", "format": "uuid"}
    row["properties"]["key"] = {"type": "string"}
    return BusinessOperation(
        operation_id=query["operationId"],
        effect="query",
        input_schema={
            "type": "object",
            "properties": {
                arg["name"]: arg["schema"]
                for arg in query["parameters"]
                if arg.get("name") in inputs
            },
        },
        output_schema={
            "type": "object",
            "properties": {
                "items": {"type": "array", "items": row},
                "page": {"type": "integer", "minimum": 1},
                "size": {"type": "integer", "minimum": 1, "maximum": 100},
                "total": {"type": "integer", "minimum": 0},
            },
            "required": ["items", "page", "size", "total"],
        },
        allowed_output_fields=output,
        allowed_item_fields=allowed_fields,
        authorize=_authorize_employee,
        execute=_list,
        mcp_eligible=True,
    )
