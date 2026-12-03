"""按当前工作区发布事实与设备许可校验已选计划和运行的可执行组合。"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from srv.core.problem import Problem
from srv.execution.services.runs import selected_axes
from srv.execution.services.selection import check_selection
from srv.resources.services.resource_queries import workspace_versions

if TYPE_CHECKING:
    from srv.resources.models import ResourceVersionRow
    from srv.workspaces.models import WorkspaceRow


def check_published_selection(
    alias: str, employee: str, workspace: WorkspaceRow, selection: dict[str, Any]
) -> dict[str, ResourceVersionRow]:
    """复核选择的活动版本及当前设备许可，仅在确有可运行的用例、角色和浏览器组合时返回发布记录。"""
    from srv.execution.services.dispatch_orm import check_runtime_dispatch

    versions = workspace_versions(alias, workspace.business_id)
    identifiers = [selection["environmentVersionId"], *selection.get("caseVersionIds", [])]
    if "suiteVersionId" in selection:
        identifiers.append(selection["suiteVersionId"])
    variants = [{"versionId": identifier} for identifier in selection.get("caseVersionIds", [])]
    selected = {}
    assets = {}
    for identifier in dict.fromkeys(identifiers):
        version = versions.select_related("resource").filter(business_id=identifier).first()
        if version is None or version.resource.workspace_id != workspace.business_id:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        if version.resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "A selected published resource was archived")
        document = version.document_json["document"]
        if version.kind == "SUITE":
            variants = document["cases"]
        assets[identifier] = {
            "kind": version.kind,
            "roleKeys": (
                [role["roleKey"] for role in document.get("roles", [])]
                if version.kind == "ENVIRONMENT"
                else []
            ),
        }
        selected[identifier] = version
    devices = {
        row.business_id: {
            "location": row.location,
            "browsers": row.capabilities.get("browsers", []),
        }
        for row in check_runtime_dispatch(alias, employee, workspace, selection["runtimeIds"])
    }
    check_selection(selection, assets, devices)
    roles = dict(
        versions.filter(
            kind="CASE", business_id__in={variant["versionId"] for variant in variants}
        ).values_list("business_id", "document_json__document__roleKey")
    )
    if not any(
        role and all(selected_axes(variant, role, selection))
        for variant in variants
        if (role := roles.get(variant["versionId"]))
    ):
        raise Problem(
            422,
            "AGENT_NO_MATCHING_CASE",
            "No published case matches this role and browser combination. Choose a different role, browser or suite.",
        )
    return selected
