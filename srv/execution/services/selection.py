"""校验执行选择的公开类型、角色与设备能力，工具和对话只使用调用方已经授权的数据。"""

from typing import Any

from srv.core.problem import Problem


def invalid_selection() -> Problem:
    """向调用方返回统一的选择校验错误，复核授权候选时避免向模型暴露员工当前无权访问的资源版本或执行设备是否存在。"""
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
    """逐项匹配环境角色、发布类型、设备位置和浏览器能力，标识合法但未在本次授权候选中出现时同样拒绝。"""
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
