"""Expose workspace requirement revisions through the same services as HTTP."""

from typing import TYPE_CHECKING

from srv.accounts.auth.authorization import Permission
from srv.core.contracts import _schema
from srv.core.problem import Problem
from srv.mcp_api.approvals import approval_operation
from srv.mcp_api.operations import (
    ApprovalAccess,
    ApprovalPreview,
    JsonObject,
    OrmApprovalCall,
    OrmApprovalOperation,
    OrmApprovalPolicy,
    RegisteredOperation,
)
from srv.mcp_api.queries import (
    IDENTIFIER,
    PAGE_FIELDS,
    WORKSPACE,
    object_schema,
    orm_query_operation,
    page_args,
)
from srv.resources.services.requirement_case_links import (
    link_requirement_case,
    list_requirement_case_links,
    requirement_case_target,
)
from srv.resources.services.requirement_documents import (
    get_requirement_document,
    list_requirement_documents,
)
from srv.workspaces.services.access_orm import authorize_workspace_member

if TYPE_CHECKING:
    from srv.workspaces.models import WorkspaceRow

_DEFS = _schema()["$defs"]
_FIELDS = _DEFS["RequirementDocumentDTO"]["properties"]
_METADATA = {
    "documentId": IDENTIFIER,
    "key": _DEFS["Key"],
    "title": _FIELDS["title"],
    "revision": _FIELDS["revision"],
    "parseStatus": _FIELDS["parseStatus"],
    "sourceName": _FIELDS["sourceName"],
    "sourceFormat": _FIELDS["sourceFormat"],
    "sha256": _DEFS["Sha256"],
    "createdAt": _DEFS["Timestamp"],
}
_LINKS = {
    **_DEFS["RequirementCaseLinkDTO"]["properties"],
    **{name: IDENTIFIER for name in ("id", "documentId", "caseVersionId")},
    "location": _DEFS["RequirementLocation"],
    **{
        name: object_schema(
            {"id": IDENTIFIER, "outcome": {"type": "string", "maxLength": 24}}, ("id", "outcome")
        )
        for name in ("automatedEvidence", "manualEvidence")
    },
}


def _list(alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject) -> JsonObject:
    del employee
    return list_requirement_documents(
        alias, workspace.business_id, page_args(args), parsed_only=True
    )


def _get(alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject) -> JsonObject:
    del employee
    detail = get_requirement_document(
        alias, workspace.business_id, args["documentId"], originals=True
    )
    del detail["originals"]
    return detail


def _links(alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject) -> JsonObject:
    del employee
    return list_requirement_case_links(
        alias, workspace.business_id, args["documentId"], page_args(args)
    )


def _authorize_link(call: OrmApprovalCall, args: JsonObject) -> None:
    authorize_workspace_member(
        call.alias, call.employee_id, args["workspaceId"], Permission.EDIT, write=True
    )


def _preview_link(call: OrmApprovalCall, args: JsonObject) -> ApprovalPreview:
    doc, version, encoded, digest = requirement_case_target(
        call.alias, args["workspaceId"], args["documentId"], args
    )
    return ApprovalPreview(
        action="LINK_REQUIREMENT_CASE",
        summary="Link an exact requirement source location to the selected published case version.",
        diff=[{"path": "sourceLocation", "changeType": "ADD", "after": encoded}],
        reference_ids=[doc["documentId"], version.business_id],
        base_revisions={
            "requirementSourceHash": doc["sha256"],
            "locationHash": digest,
            "caseHash": version.sha256,
        },
    )


def _link_current(call: OrmApprovalCall, args: JsonObject, base: JsonObject) -> bool:
    try:
        return _preview_link(call, args).base_revisions == base
    except Problem as problem:
        if problem.status in (404, 422):
            return False
        raise


def _apply_link(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
    return link_requirement_case(
        call.alias, args["workspaceId"], call.employee_id, args["documentId"], args
    )


def _link_operation() -> OrmApprovalOperation:
    fields = {
        **WORKSPACE,
        "documentId": IDENTIFIER,
        "caseVersionId": IDENTIFIER,
        "location": _DEFS["RequirementLocation"],
    }
    return approval_operation(
        operation_id="createRequirementCaseLink",
        input_schema=object_schema(fields, tuple(fields)),
        approval=OrmApprovalPolicy(
            authorize=_authorize_link,
            access=lambda _: ApprovalAccess(permission=Permission.EDIT),
            preview=_preview_link,
            is_current=_link_current,
            execute=_apply_link,
            receipt_schema=object_schema(
                _LINKS, tuple(_DEFS["RequirementCaseLinkDTO"]["required"])
            ),
        ),
    )


def requirement_operations() -> list[RegisteredOperation]:
    """Publish server-paged summaries and exact parsed sources for test design tools."""
    return [
        orm_query_operation(
            "listRequirementDocuments",
            _list,
            inputs=PAGE_FIELDS,
            outputs={
                **_METADATA,
                "attachmentCount": _FIELDS["attachmentCount"],
                "linkedCaseCount": _FIELDS["linkedCaseCount"],
            },
            paginated=True,
        ),
        orm_query_operation(
            "getRequirementDocument",
            _get,
            inputs={"documentId": IDENTIFIER},
            required=("documentId",),
            outputs={
                **_METADATA,
                "source": _DEFS["RequirementSource"],
                "markdown": _FIELDS["markdown"],
                "originalAvailable": _FIELDS["originalAvailable"],
            },
        ),
        orm_query_operation(
            "listRequirementCaseLinks",
            _links,
            inputs={**PAGE_FIELDS, "documentId": IDENTIFIER},
            required=("documentId",),
            outputs=_LINKS,
            paginated=True,
        ),
        _link_operation(),
    ]
