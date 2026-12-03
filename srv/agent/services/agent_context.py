"""Centrally define public fields and text identifier boundaries for model context and plan preview.

Original configuration and irrelevant references are kept from being sent.
"""

from __future__ import annotations

import re
from typing import Any, TYPE_CHECKING

# Identifiers may sit directly next to Chinese without spaces, but a UUID must not be sliced out of
# a longer alphanumeric token and treated as a user-specified run.
UUID_IN_TEXT = re.compile(r"\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b", re.I | re.ASCII)
PLAN_FIELDS = {
    "suiteVersionId",
    "environmentVersionId",
    "browsers",
    "runtimeIds",
    "roleKeys",
    "overlapPolicy",
    "maxCaseRetries",
}


if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow


def safe_plan(row: ExecutionPlanRow) -> dict[str, Any]:
    """Use positive selection to project only previewable plan fields.

    Variables and future operation options must not automatically leak into provider requests or
    employee conversations.
    """
    return {
        "name": row.name,
        "revision": row.revision,
        **{k: row.selection[k] for k in PLAN_FIELDS},
    }


def _visible_selection(selection: dict[str, Any], devices: set[str], versions: set[str]) -> bool:
    """History turns may only reuse devices and published versions currently selectable in the catalog.

    This includes the suite in the original plan preview and every case of a direct run.
    """
    referenced = {selection["environmentVersionId"], *selection.get("caseVersionIds", [])}
    if "suiteVersionId" in selection:
        referenced.add(selection["suiteVersionId"])
    return referenced <= versions and set(selection["runtimeIds"]) <= devices
