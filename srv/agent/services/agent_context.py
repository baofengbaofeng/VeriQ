"""集中定义模型上下文与计划预览共用的公开字段和文本标识边界，避免发送原配置及无关引用。"""

from __future__ import annotations

import re
from typing import Any, TYPE_CHECKING

# 标识可直接邻接中文而不带空格，但不能从较长的英数标记中截出一个 UUID 当成用户指定的运行。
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
    """使用正向选择投影计划中允许预览的字段，避免变量和日后新增的操作选项自动穿透到供应商请求或员工对话。"""
    return {
        "name": row.name,
        "revision": row.revision,
        **{k: row.selection[k] for k in PLAN_FIELDS},
    }


def _visible_selection(selection: dict[str, Any], devices: set[str], versions: set[str]) -> bool:
    """历史轮次只能复用目前目录中有权选择的设备和发布版本，包括原计划预览中的套件以及直接运行的每个用例。"""
    referenced = {selection["environmentVersionId"], *selection.get("caseVersionIds", [])}
    if "suiteVersionId" in selection:
        referenced.add(selection["suiteVersionId"])
    return referenced <= versions and set(selection["runtimeIds"]) <= devices
