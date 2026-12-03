"""Validate the public kinds, roles, and device capabilities of an execution selection.

Tools and conversations use only data the caller already authorized.
"""

from typing import Any

from srv.core.problem import Problem


def invalid_selection() -> Problem:
    """Return a uniform selection validation error to the caller.

    Candidate rechecks avoid exposing to the model whether resource versions or execution devices the
    employee currently cannot access exist.
    """
    return Problem(
        422,
        "AGENT_SELECTION_INVALID",
        "Choose published assets, roles and Runtimes from the available list",
    )


def check_selection(
    selection: dict[str, Any] | None,
    assets: dict[str, dict[str, Any]],
    runtimes: dict[str, dict[str, Any]],
) -> None:
    """Match environment roles, publish kinds, device locations, and browser capabilities item by item.

    A valid ID that does not appear among this authorization's candidates is rejected too.
    """
    if not isinstance(selection, dict):
        raise invalid_selection()
    env = assets.get(selection["environmentVersionId"], {})
    if env.get("kind") != "ENVIRONMENT" or not set(selection["roleKeys"]) <= set(env["roleKeys"]):
        raise invalid_selection()
    if (
        "suiteVersionId" in selection
        and assets.get(selection["suiteVersionId"], {}).get("kind") != "SUITE"
    ):
        raise invalid_selection()
    if any(
        assets.get(cid, {}).get("kind") != "CASE" for cid in selection.get("caseVersionIds", [])
    ):
        raise invalid_selection()
    devices = [runtimes[rid] for rid in selection["runtimeIds"] if rid in runtimes]
    if len(devices) != len(selection["runtimeIds"]) or len({d["location"] for d in devices}) != 1:
        raise invalid_selection()
    if (
        selection.get("executionLocation")
        and selection["executionLocation"] != devices[0]["location"]
    ):
        raise invalid_selection()
    if not set(selection["browsers"]) <= {b for d in devices for b in d["browsers"]}:
        raise invalid_selection()
