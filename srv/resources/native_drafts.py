"""Handle resource drafts, frozen validation input, and in-transaction form receipts."""

from typing import Any

from rest_framework.request import Request

from srv.accounts.auth.authorization import Permission
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.resources.models import (
    ResourceDraftRow,
    ResourceRow,
)
from srv.resources.services.draft_commands_orm import create_resource_draft, save_resource_draft
from srv.resources.services.resource_queries import get_workspace_draft, get_workspace_resource
from srv.transport.native_control import (
    native_employee,
    native_state,
)
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace


def workspace_resource(request: Request, workspace_id: str, resource_id: str) -> ResourceRow:
    """Read the target resource in the authorized workspace through the current Django request's alias.

    The same ID in another workspace is rejected.
    """
    return get_workspace_resource(native_state(request).alias, workspace_id, resource_id)


def workspace_resource_draft(
    request: Request, workspace_id: str, resource_id: str
) -> ResourceDraftRow:
    """Read an editable draft in the authorized workspace through the current Django request's alias.

    The original revision and editor are preserved.
    """
    return get_workspace_draft(native_state(request).alias, workspace_id, resource_id)


def record_resource_form(
    request: Request, row: ResourceDraftRow, action: str, *, previous_http: bool = False
) -> None:
    """Associate the actual submission with a valid private form origin."""
    if FORM_ORIGIN_HEADER not in request.headers:
        return
    kind = row.document_json["kind"]
    if kind == "DATASET" and (
        previous_http or row.document_json["document"].get("source", {}).get("kind") == "HTTP"
    ):
        kind = "HTTP_DATASET"
    if kind in {"ENVIRONMENT", "FIXTURE", "HTTP_DATASET"}:
        record_workspace_form_receipt(
            request,
            row.workspace_id,
            action,
            row.resource_id,
            capability=kind,
            revision=row.revision,
        )


def editable_resource(
    request: Request,
    workspace_id: str,
    resource_id: str,
    permission: Permission = Permission.EDIT,
) -> tuple[WorkspaceRow, ResourceRow]:
    """Confirm current write permission and the resource's archive state.

    Environment assets additionally verify their dedicated permission.
    """
    workspace = authorize_workspace(request, workspace_id, permission, write=True)
    resource = workspace_resource(request, workspace_id, resource_id)
    if resource.kind == "ENVIRONMENT":
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
    if resource.status == "ARCHIVED":
        raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
    return workspace, resource


def create_draft_resource(
    request: Request,
    workspace: WorkspaceRow,
    data: dict[str, Any],
    config: Settings | None,
    *,
    form_action: str = "resource.created",
) -> ResourceRow:
    """Write the resource and first draft through the authorized employee.

    Associate the current browser's private form receipt only on creation.
    """
    resource, draft = create_resource_draft(
        native_state(request).alias,
        native_employee(request).business_id,
        workspace.business_id,
        data,
        config,
    )
    if draft is not None:
        record_resource_form(request, draft, form_action)
    return resource


# Resource and model-history HTTP handlers use this shared draft-save interface.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def update_draft_resource(
    request: Request,
    workspace: WorkspaceRow,
    resource_id: str,
    expected_revision: int,
    content: dict[str, Any],
    config: Settings | None,
) -> ResourceDraftRow:
    """Save the draft revision under the employee's current edit permission.

    The browser boundary appends applicable private form receipts and the earlier connection
    classification.
    """
    workspace_id = workspace.business_id
    resource = workspace_resource(request, workspace_id, resource_id)
    if resource.kind == "ENVIRONMENT":
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
    previous_http = (
        FORM_ORIGIN_HEADER in request.headers
        and resource.kind == "DATASET"
        and resource.status != "ARCHIVED"
        and workspace_resource_draft(request, workspace_id, resource_id)
        .document_json.get("document", {})
        .get("source", {})
        .get("kind")
        == "HTTP"
    )
    row = save_resource_draft(
        native_state(request).alias,
        native_employee(request).business_id,
        resource,
        expected_revision,
        content,
        config,
    )
    record_resource_form(request, row, "resource.draft_updated", previous_http=previous_http)
    return row
