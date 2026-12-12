"""Bind authorized manual execution and defect operations to MCP."""

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING

from srv.accounts.auth.authorization import Permission
from srv.core.contracts import _schema
from srv.core.problem import Problem
from srv.mcp_api.approvals import approval_operation
from srv.mcp_api.operations import ApprovalAccess, ApprovalPreview, JsonObject, OrmApprovalCall
from srv.mcp_api.operations import OrmApprovalOperation, OrmApprovalPolicy, RegisteredOperation
from srv.mcp_api.queries import (
    IDENTIFIER,
    expanded_schema,
    PAGE_FIELDS,
    WORKSPACE,
    object_schema,
    orm_query_operation,
    page_args,
)
from srv.quality.dashboard import DASHBOARD_WINDOWS, DEFAULT_DASHBOARD_DAYS, quality_dashboard
from srv.quality.defects import create_defect, defect, defect_detail, list_defects, update_defect
from srv.quality.manual_executions import (
    assign_manual_execution,
    complete_manual_execution,
    list_manual_executions,
)
from srv.quality.manual_executions import manual_detail, manual_execution, record_manual_step
from srv.workspaces.services.access_orm import authorize_workspace_member

if TYPE_CHECKING:
    from srv.workspaces.models import WorkspaceRow

_DEFS = _schema()["$defs"]


_MANUAL = expanded_schema("ManualExecutionDTO")
_DEFECT = expanded_schema("TestDefectDTO")


def _dashboard(
    alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject
) -> JsonObject:
    # The workspace dashboard aggregates all authorized records without filtering by employee.
    del employee
    return quality_dashboard(alias, workspace.business_id, args.get("days", DEFAULT_DASHBOARD_DAYS))


def _list_manual(
    alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject
) -> JsonObject:
    del employee
    return list_manual_executions(alias, workspace.business_id, page_args(args))


def _get_manual(
    alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject
) -> JsonObject:
    del employee
    return manual_detail(alias, manual_execution(alias, workspace.business_id, args["executionId"]))


def _list_defects(
    alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject
) -> JsonObject:
    del employee
    return list_defects(alias, workspace.business_id, page_args(args))


def _get_defect(
    alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject
) -> JsonObject:
    del employee
    return defect_detail(alias, defect(alias, workspace.business_id, args["defectId"]))


def _create_data(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
    assert call.operation_id is not None
    return {**args["change"], "requestId": call.operation_id}


def _assign(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
    return assign_manual_execution(
        call.alias, args["workspaceId"], call.employee_id, _create_data(call, args)
    )


def _record(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
    row = manual_execution(call.alias, args["workspaceId"], args["executionId"])
    return record_manual_step(call.alias, row, call.employee_id, args["number"], args["change"])


def _complete(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
    row = manual_execution(call.alias, args["workspaceId"], args["executionId"])
    return complete_manual_execution(call.alias, row, call.employee_id, args["change"]["revision"])


def _create_defect(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
    return create_defect(
        call.alias,
        args["workspaceId"],
        call.employee_id,
        _create_data(call, args),
        call.database.settings,
    )


def _update_defect(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
    row = defect(call.alias, args["workspaceId"], args["defectId"])
    return update_defect(call.alias, row, call.employee_id, args["change"])


def _current_revision(call: OrmApprovalCall, args: JsonObject) -> int | None:
    workspace = args["workspaceId"]
    if execution := args.get("executionId"):
        row = manual_execution(call.alias, workspace, execution)
        if row.assignee_id != call.employee_id:
            raise Problem(
                403, "MANUAL_ASSIGNMENT_REQUIRED", "The assigned tester must record this execution"
            )
        return int(row.revision)
    if identifier := args.get("defectId"):
        return int(defect(call.alias, workspace, identifier).revision)
    return None


@dataclass(frozen=True)
class _QualityWrite:  # pylint: disable=too-many-instance-attributes
    """Bind one public operation to its body, permission, preview, and domain write."""

    operation: str
    action: str
    summary: str
    request_schema: str
    policy: Permission
    targets: JsonObject
    execute: Callable[[OrmApprovalCall, JsonObject], JsonObject]
    receipt: JsonObject
    excluded_fields: tuple[str, ...] = ()

    def bind(self) -> OrmApprovalOperation:
        """Use the same explicit employee approval lifecycle as other MCP writes."""
        change = expanded_schema(self.request_schema)
        if "requestId" in change["required"]:
            del change["properties"]["requestId"]
            change["required"].remove("requestId")
        for field in self.excluded_fields:
            change["properties"].pop(field, None)
        inputs = {**WORKSPACE, **self.targets, "change": change}

        def authorize(call: OrmApprovalCall, args: JsonObject) -> None:
            authorize_workspace_member(
                call.alias, call.employee_id, args["workspaceId"], self.policy, write=True
            )

        def preview(call: OrmApprovalCall, args: JsonObject) -> ApprovalPreview:
            revision = _current_revision(call, args)
            if revision is not None and revision != args["change"]["revision"]:
                raise Problem(
                    409,
                    "QUALITY_REVISION_CONFLICT",
                    "Review the latest revision before preparing a change",
                )
            references = [args[key] for key in self.targets if key.endswith("Id")]
            references.extend(value for key, value in args["change"].items() if key.endswith("Id"))
            return ApprovalPreview(
                action=self.action,
                summary=self.summary,
                diff=[{"path": "change", "changeType": "SET", "after": args["change"]}],
                reference_ids=references,
                base_revisions={"revision": revision} if revision is not None else {},
            )

        def current(call: OrmApprovalCall, args: JsonObject, base: JsonObject) -> bool:
            try:
                return _current_revision(call, args) == base.get("revision")
            except Problem as problem:
                if problem.status == 404:
                    return False
                raise

        return approval_operation(
            operation_id=self.operation,
            input_schema=object_schema(inputs, tuple(inputs)),
            approval=OrmApprovalPolicy(
                authorize=authorize,
                preview=preview,
                is_current=current,
                execute=self.execute,
                receipt_schema=self.receipt,
                access=lambda _: ApprovalAccess(permission=self.policy),
            ),
        )


def quality_operations() -> list[RegisteredOperation]:
    """Publish workspace quality queries and versioned audited mutations."""
    execution = {"executionId": IDENTIFIER}
    defect_id = {"defectId": IDENTIFIER}
    writes = (
        _QualityWrite(
            "assignManualExecution",
            "ASSIGN_MANUAL_TEST",
            "Assign a manual test.",
            "ManualExecutionCreate",
            Permission.EDIT,
            {},
            _assign,
            _MANUAL,
        ),
        _QualityWrite(
            "recordManualStep",
            "RECORD_MANUAL_STEP",
            "Record a manual step observation.",
            "ManualStepWrite",
            Permission.EXECUTE,
            {**execution, "number": {"type": "integer", "minimum": 1, "maximum": 100}},
            _record,
            _MANUAL,
        ),
        _QualityWrite(
            "completeManualExecution",
            "COMPLETE_MANUAL_TEST",
            "Complete a manual test.",
            "ManualExecutionComplete",
            Permission.EXECUTE,
            execution,
            _complete,
            _MANUAL,
        ),
        _QualityWrite(
            "createTestDefect",
            "CREATE_TEST_DEFECT",
            "Record a defect from failed test evidence.",
            "TestDefectCreate",
            Permission.EDIT,
            {},
            _create_defect,
            _DEFECT,
            excluded_fields=("attachments",),
        ),
        _QualityWrite(
            "updateTestDefect",
            "UPDATE_TEST_DEFECT",
            "Update a defect or record its passing retest.",
            "TestDefectUpdate",
            Permission.EDIT,
            defect_id,
            _update_defect,
            _DEFECT,
        ),
    )
    return [
        orm_query_operation(
            "getQualityDashboard",
            _dashboard,
            inputs={
                "days": {
                    "type": "integer",
                    "enum": list(DASHBOARD_WINDOWS),
                    "default": DEFAULT_DASHBOARD_DAYS,
                }
            },
            outputs={
                name: _DEFS["QualityDashboardDTO"]["properties"][name]
                for name in _DEFS["QualityDashboardDTO"]["required"]
            },
        ),
        orm_query_operation(
            "listManualExecutions",
            _list_manual,
            inputs=PAGE_FIELDS,
            outputs={k: v for k, v in _MANUAL["properties"].items() if k != "steps"},
            paginated=True,
        ),
        orm_query_operation(
            "getManualExecution",
            _get_manual,
            inputs=execution,
            required=("executionId",),
            outputs=_MANUAL["properties"],
        ),
        orm_query_operation(
            "listTestDefects",
            _list_defects,
            inputs=PAGE_FIELDS,
            outputs={k: v for k, v in _DEFECT["properties"].items() if k != "runId"},
            paginated=True,
        ),
        orm_query_operation(
            "getTestDefect",
            _get_defect,
            inputs=defect_id,
            required=("defectId",),
            outputs=_DEFECT["properties"],
        ),
        *(write.bind() for write in writes),
    ]
