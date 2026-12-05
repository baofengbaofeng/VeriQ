"""Read the paged execution matrix without writing runs or revalidation jobs."""

from typing import Any

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.core.problem import Problem
from srv.execution.run_queue_orm import RunSelection
from srv.execution.services.dispatch_orm import check_runtime_dispatch
from srv.execution.services.plan_queries_orm import get_workspace_plan
from srv.execution.services.runs import FrozenValidation, _admit_matrix
from srv.resources.datasets.services.connected_datasets import (
    http_capabilities,
    required_revalidation,
)
from srv.transport.pagination import Page
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import workspace_actor


def preview_plan_matrix(
    alias: str,
    employee_id: str,
    workspace: WorkspaceRow,
    plan_id: str,
    revision: int,
    page: Page,
) -> dict[str, Any]:
    """Preview the pinned plan revision and devices authorized for the current employee."""
    workspace_id = workspace.business_id
    Authorization.require(
        workspace_actor(employee_id, workspace), WorkspaceScope(workspace_id), Permission.EXECUTE
    )
    if workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    plan = get_workspace_plan(alias, workspace_id, plan_id)
    if plan.archived or plan.revision != revision:
        raise Problem(409, "PLAN_REVISION_CONFLICT", "Current active plan revision required")

    selection = RunSelection(alias, workspace_id)
    data = selection.active_plan_selection(plan)
    runtimes = check_runtime_dispatch(alias, employee_id, workspace, data["runtimeIds"])
    dispatch = selection.dispatch(data, runtimes)
    suite, source, validation, bundle, receipt = selection.published(
        data["suiteVersionId"], "SUITE"
    )
    required_revalidation(source, bundle, validation.required_capabilities)
    frozen = FrozenValidation(validation.business_id, validation.snapshot_hash)
    entries = _admit_matrix([(suite, source, frozen, receipt.compiled_bundle_sha256)], data, None)
    engine = source["engineVersion"]
    needs_connected = any(asset["kind"] == "DATASET" for asset in source["assets"])
    needs_http = bool(http_capabilities(source))
    eligible = []
    for runtime in runtimes:
        caps = runtime.capabilities
        if (
            caps["engineVersion"] == engine
            and "TEST" in caps.get("jobKinds", ("TEST", "CLEANUP"))
            and (not needs_connected or caps.get("connectedDatasets") == "2.0")
            and (not needs_http or caps.get("httpDatasets") == "1.0")
        ):
            eligible.append(runtime)

    compatible = {
        browser: [
            runtime.business_id
            for runtime in eligible
            if browser in runtime.capabilities["browsers"]
        ]
        for browser in data["browsers"]
    }
    start = (page.page - 1) * page.size
    items = []
    total = 0
    for index, variant in enumerate(
        selection.variants(entries, dispatch, data.get("variables", {}))
    ):
        if start <= index < start + page.size:
            items.append(
                {
                    **variant.matrix_coordinates(),
                    "compatibleRuntimeIds": compatible[variant.browser],
                }
            )
        total = index + 1
    return {
        "planId": plan.business_id,
        "revision": plan.revision,
        "suiteVersionId": data["suiteVersionId"],
        "environmentVersionId": dispatch.environment_id,
        "executionLocation": dispatch.location,
        "engineVersion": engine,
        **page.result(items, total),
    }
