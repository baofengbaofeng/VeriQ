"""Share MCP employee query workspace authorization, paging parameters, and output field constraints.

Business catalogs bind their existing query entry points through them.
"""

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
    """Use REST-consistent default page and page size.

    The search term is trimmed and handed to the shared backend paging object.
    """
    return Page(args.get("page", 1), args.get("size", 25), args.get("q", "").strip())


def object_schema(fields: JsonObject, required: tuple[str, ...] = ()) -> JsonObject:
    """Let the domain caller explicitly declare allowed fields and required keys.

    Additional properties are closed so derived contracts can further tighten the field scope.
    """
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
    """Reuse the workspace and paging contracts for native queries.

    Domain reads run after rechecking employee membership permission in the same Django transaction.
    """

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
