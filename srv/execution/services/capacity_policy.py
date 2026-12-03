"""Capacity pool keys and limits derive from job scope and frozen capability.

Device claims and expired reclamation use the same fixed order and occupancy granularity.
"""

from typing import Any

from srv.config.settings import Settings


def capacity_requirements(
    settings: Settings,
    workspace_id: str,
    job_kind: str,
    capabilities: dict[str, Any],
    runtime_id: str,
) -> list[tuple[str, int]]:
    """Return ordered capacity keys from global to resource.

    A repeated resource occupies one slot, and exclusive and ordinary execution reuse the same ledger
    key.
    """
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
