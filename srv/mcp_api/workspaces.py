"""工作区发现复用 REST 的员工成员查询与分页契约，让调用方可以取得后续工具请求所需的工作区标识。"""

from srv.core.validation import api_document
from srv.mcp_api.operations import JsonObject, OrmReadOperation
from srv.transport.pagination import Page


def _list(alias: str, employee_id: str, args: JsonObject) -> JsonObject:
    """按当前员工的成员关系查询工作区，用同样的页码、搜索和归档条件分页，员工标识由已验证身份提供。"""
    from srv.workspaces.services.access_orm import (
        search_workspaces,
        visible_workspaces,
        workspace_page,
    )

    page = Page(args.get("page", 1), args.get("size", 25), args.get("q", "").strip())
    query = visible_workspaces(alias, employee_id)
    if page.q:
        query = search_workspaces(query, page.q)
    if "archived" in args:
        query = query.filter(archived=args["archived"])
    rows, total = workspace_page(query, page)
    return page.result(
        [
            {
                "id": row.business_id,
                "key": row.key,
                "name": row.name,
                "role": row.member_role,
                "archived": row.archived,
            }
            for row in rows
        ],
        total,
    )


def workspace_operation() -> OrmReadOperation:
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
    return OrmReadOperation(
        operation_id=query["operationId"],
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
        read=_list,
        mcp_eligible=True,
    )
