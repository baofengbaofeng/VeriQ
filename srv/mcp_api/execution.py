"""Register employee read-only tools for execution plans and Runtime.

Operators can obtain authorized summary fields when choosing target versions and devices.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from srv.core.clock import now
from srv.core.contracts import _schema
from srv.devices.services.runtime_directory_orm import (
    RUNTIME_STATUSES,
    runtime_directory_page,
    runtime_presence,
    workspace_runtime_rows,
)
from srv.execution.services.plan_queries_orm import (
    PlanFilters,
    MAX_PLAN_REVISION,
    get_workspace_plan,
    plan_page,
)
from srv.mcp_api.operations import JsonObject, OrmReadOperation
from srv.mcp_api.queries import (
    IDENTIFIER,
    INTEGER,
    KEY,
    PAGE_FIELDS,
    WORKSPACE,
    object_schema,
    orm_query_operation,
    page_args,
)
from srv.execution.services.plan_matrix_orm import preview_plan_matrix
from srv.workspaces.services.access_orm import authorize_workspace_member

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow
    from srv.workspaces.models import WorkspaceRow

_STRING = {"type": "string"}
_BOOLEAN = {"type": "boolean"}
_BROWSER_LIST = {"type": "array", "items": _schema()["$defs"]["Browser"]}
_RUNTIME_STATUS = {"type": "string", "enum": sorted(RUNTIME_STATUSES)}
_PLAN = {
    "planId": IDENTIFIER,
    "name": _STRING,
    "revision": INTEGER,
    "archived": _BOOLEAN,
    "suiteVersionId": IDENTIFIER,
    "environmentVersionId": IDENTIFIER,
    "roleKeys": {"type": "array", "items": KEY},
    "browsers": _BROWSER_LIST,
    "runtimeIds": {"type": "array", "items": IDENTIFIER},
    "overlapPolicy": {"type": "string", "enum": ["QUEUE", "SKIP", "REJECT"]},
    "maxCaseRetries": {"type": "integer", "minimum": 0},
}
_RUNTIME = {
    "id": IDENTIFIER,
    "name": _STRING,
    "location": _STRING,
    "status": _RUNTIME_STATUS,
    "browsers": _BROWSER_LIST,
    "allowCredentialDelivery": _BOOLEAN,
}
_COUNT = {"type": "integer", "minimum": 0}
_REVISION = {**INTEGER, "maximum": MAX_PLAN_REVISION}
_NULL = {"type": "null"}
_VARIANT = {
    "suiteEntryIndex": _COUNT,
    "caseVersionId": IDENTIFIER,
    "datasetVersionId": {"anyOf": [IDENTIFIER, _NULL]},
    "rowKey": {"type": ["string", "null"]},
    "roleKey": _STRING,
    "browser": _BROWSER_LIST["items"],
    "compatibleRuntimeIds": {"type": "array", "items": IDENTIFIER, "maxItems": 20},
}
_MATRIX = {
    "planId": IDENTIFIER,
    "revision": _REVISION,
    "suiteVersionId": IDENTIFIER,
    "environmentVersionId": IDENTIFIER,
    "executionLocation": {"enum": ["MANAGED_CLOUD", "CONNECTED_LOCAL"]},
    "engineVersion": _STRING,
    "items": {"type": "array", "items": object_schema(_VARIANT, tuple(_VARIANT)), "maxItems": 100},
    "page": PAGE_FIELDS["page"],
    "size": PAGE_FIELDS["size"],
    "total": _COUNT,
    "totalPages": _COUNT,
}


def _runtimes(
    alias: str, employee_id: str, workspace: WorkspaceRow, args: JsonObject
) -> JsonObject:
    """Filter and page within the verified employee's current device scope.

    Only capabilities the tool needs and available delivery states are exposed.
    """
    page = page_args(args)
    excluded = [args["excludeStatus"]] if "excludeStatus" in args else []
    rows, _, visibility = workspace_runtime_rows(alias, employee_id, workspace)
    observed = now()
    selected, total = runtime_directory_page(rows, visibility, page, observed, excluded)
    return page.result(
        [
            {
                "id": row.runtime_id,
                "name": row.runtime.name,
                "location": row.runtime.location,
                "status": runtime_presence(row.runtime, observed),
                "browsers": row.runtime.capabilities.get("browsers", []),
                "allowCredentialDelivery": (
                    row.active
                    and row.allow_credential_delivery
                    and row.runtime.trust_status == "MANAGED"
                ),
            }
            for row in selected
        ],
        total,
    )


def _summary(plan: ExecutionPlanRow) -> JsonObject:
    """List fixed execution-selection fields and link the plan ID and revision.

    Environment variables and data outside the tool contract are omitted.
    """
    return {
        "planId": plan.business_id,
        "name": plan.name,
        "revision": plan.revision,
        "archived": plan.archived,
        **{
            key: plan.selection[key]
            for key in _PLAN.keys() - {"planId", "name", "revision", "archived"}
        },
    }


def _plans(alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject) -> JsonObject:
    """Reuse stable paging from the workspace execution plan catalog.

    Names, version selections, and scheduling policy are presented in a fixed tool projection.
    """
    page = page_args(args)
    rows, total = plan_page(
        alias,
        workspace.business_id,
        page,
        PlanFilters(archived=args.get("archived"), name=args.get("name")),
    )
    return page.result([_summary(plan) for plan in rows], total)


def _plan(alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject) -> JsonObject:
    """Read one plan by ID within the currently authorized space.

    The same allowlist as the list excludes plan variables.
    """
    return _summary(get_workspace_plan(alias, workspace.business_id, args["planId"]))


def _plan_matrix(alias: str, employee_id: str, args: JsonObject) -> JsonObject:

    workspace = authorize_workspace_member(alias, employee_id, args["workspaceId"])
    return preview_plan_matrix(
        alias, employee_id, workspace, args["planId"], args["revision"], page_args(args)
    )


def execution_operations() -> list[OrmReadOperation]:
    """Register in-workspace queries for devices and execution plans.

    Device dispatch summaries and plan fields without variable values are offered to the tool
    manifest for on-demand selection.
    """
    return [
        orm_query_operation(
            "listRuntimes",
            _runtimes,
            paginated=True,
            inputs={**PAGE_FIELDS, "excludeStatus": _RUNTIME_STATUS},
            outputs=_RUNTIME,
        ),
        orm_query_operation(
            "listExecutionPlans",
            _plans,
            paginated=True,
            inputs={
                **PAGE_FIELDS,
                "archived": _BOOLEAN,
                "name": {**_STRING, "minLength": 1, "maxLength": 160},
            },
            outputs=_PLAN,
        ),
        orm_query_operation(
            "getExecutionPlan",
            _plan,
            inputs={"planId": IDENTIFIER},
            required=("planId",),
            outputs=_PLAN,
        ),
        OrmReadOperation(
            operation_id="previewExecutionPlanMatrix",
            input_schema=object_schema(
                {
                    **WORKSPACE,
                    "planId": IDENTIFIER,
                    "revision": _REVISION,
                    "page": PAGE_FIELDS["page"],
                    "size": PAGE_FIELDS["size"],
                },
                ("workspaceId", "planId", "revision"),
            ),
            output_schema=object_schema(_MATRIX, tuple(_MATRIX)),
            allowed_output_fields=frozenset(_MATRIX),
            allowed_item_fields=frozenset(_VARIANT),
            read=_plan_matrix,
            mcp_eligible=True,
        ),
    ]
