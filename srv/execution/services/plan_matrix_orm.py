"""Read the paged execution matrix without writing runs or revalidation jobs."""

from collections.abc import Iterable
from typing import Any

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.core.problem import Problem
from srv.devices.models import RuntimeRow
from srv.execution.run_queue_orm import RunSelection
from srv.execution.services.dispatch_orm import check_runtime_dispatch
from srv.execution.services.plan_queries_orm import get_workspace_plan
from srv.execution.services.runs import (
    FrozenValidation,
    _admit_matrix,
    _MatrixSource,
    _CaseAxes,
    _RunVariant,
)
from srv.resources.datasets.services.connected_datasets import (
    http_capabilities,
    required_revalidation,
)
from srv.transport.pagination import Page
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import workspace_actor


def _frozen_matrix(
    selection: RunSelection, data: dict[str, Any]
) -> tuple[dict[str, Any], list[tuple[_MatrixSource, _CaseAxes]]]:
    suite, source, validation, bundle, receipt = selection.published(
        data["suiteVersionId"], "SUITE"
    )
    required_revalidation(source, bundle, validation.required_capabilities)
    frozen = FrozenValidation(validation.business_id, validation.snapshot_hash)
    entries = _admit_matrix([(suite, source, frozen, receipt.compiled_bundle_sha256)], data, None)
    return source, entries


def _compatible_runtimes(
    runtimes: list[RuntimeRow], source: dict[str, Any], browsers: list[str]
) -> dict[str, list[str]]:
    engine = source["engineVersion"]
    needs_connected = any(asset["kind"] == "DATASET" for asset in source["assets"])
    needs_http = bool(http_capabilities(source))
    eligible = []
    for runtime in runtimes:
        caps = runtime.capabilities
        if caps["engineVersion"] != engine or "TEST" not in caps.get(
            "jobKinds", ("TEST", "CLEANUP")
        ):
            continue
        if (not needs_connected or caps.get("connectedDatasets") == "2.0") and (
            not needs_http or caps.get("httpDatasets") == "1.0"
        ):
            eligible.append(runtime)

    return {
        browser: [
            runtime.business_id
            for runtime in eligible
            if browser in runtime.capabilities["browsers"]
        ]
        for browser in browsers
    }


def _variant_page(
    variants: Iterable[_RunVariant], compatible: dict[str, list[str]], page: Page
) -> dict[str, Any]:
    start = (page.page - 1) * page.size
    items = []
    total = 0
    for index, variant in enumerate(variants):
        if start <= index < start + page.size:
            items.append(
                {
                    **variant.matrix_coordinates(),
                    "compatibleRuntimeIds": compatible[variant.browser],
                }
            )
        total = index + 1
    return page.result(items, total)


# The MCP and native HTTP adapters call this shared operation with their respective authenticated context.
def preview_plan_matrix(  # pylint: disable=too-many-arguments,too-many-positional-arguments
    alias: str,
    employee_id: str,
    workspace: WorkspaceRow,
    plan_id: str,
    revision: int,
    page: Page,
) -> dict[str, Any]:
    """Preview the pinned plan revision and devices authorized for the current employee."""
    Authorization.require(
        workspace_actor(employee_id, workspace),
        WorkspaceScope(workspace.business_id),
        Permission.EXECUTE,
    )
    if workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    plan = get_workspace_plan(alias, workspace.business_id, plan_id)
    if plan.archived or plan.revision != revision:
        raise Problem(409, "PLAN_REVISION_CONFLICT", "Current active plan revision required")

    selection = RunSelection(alias, workspace.business_id)
    data = selection.active_plan_selection(plan)
    runtimes = check_runtime_dispatch(alias, employee_id, workspace, data["runtimeIds"])
    dispatch = selection.dispatch(data, runtimes)
    source, entries = _frozen_matrix(selection, data)
    compatible = _compatible_runtimes(runtimes, source, data["browsers"])
    if page.sort:
        entries = sorted(
            entries, key=lambda entry: entry[1].ordinal, reverse=page.sort[0] == "-entry"
        )
    variants = selection.variants(entries, dispatch, data.get("variables", {}))
    return {
        "planId": plan.business_id,
        "revision": plan.revision,
        "suiteVersionId": data["suiteVersionId"],
        "environmentVersionId": dispatch.environment_id,
        "executionLocation": dispatch.location,
        "engineVersion": source["engineVersion"],
        **_variant_page(variants, compatible, page),
    }
