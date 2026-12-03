"""容量池键与上限由作业范围及冻结能力派生，设备领取和过期回收使用同一固定排序及占用粒度。"""

from typing import Any

from srv.config.settings import Settings


def capacity_requirements(
    settings: Settings,
    workspace_id: str,
    job_kind: str,
    capabilities: dict[str, Any],
    runtime_id: str,
) -> list[tuple[str, int]]:
    """返回从全局到资源的有序容量键，重复资源只占一个槽位，独占与一般执行复用相同的账本键。"""
    kind = "browser" if job_kind == "TEST" else "compile" if job_kind == "VALIDATE" else "cleanup"
    global_limit = 4 if kind == "browser" else getattr(settings, kind + "_slots")
    pools = [
        (f"00/global/{kind}", global_limit),
        (f"01/workspace/{workspace_id}/{kind}", 2 if kind == "browser" else 1),
        (f"02/runtime/{runtime_id}", settings.runtime_job_slots),
    ]
    environment = capabilities.get("environmentVersionId")
    if environment and kind == "browser":
        pools.append((f"03/environment/{workspace_id}/{environment}", 2))
    for key in capabilities.get("resourceKeys", []):
        pools.append((f"04/resource/{workspace_id}/{key}", 1))
    return sorted(dict(pools).items())
