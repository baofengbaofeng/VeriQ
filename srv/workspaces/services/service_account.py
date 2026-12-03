"""服务账号与令牌在 Workspace 管理权限下创建、签发与吊销，并供维护端点与 service enroll 消费 Bearer。consume
只接受未吊销哈希匹配令牌；require_maintenance

额外校验账号未禁用与维护资格。DTO 与列表响应不返回令牌明文，签发接口仅当时回显一次。
"""

from srv.core.problem import Problem

SERVICE_TOKEN_PURPOSES = frozenset({"RUNTIME_ENROLLMENT", "MAINTENANCE", "EXECUTION"})


def require_form_token_purpose(origin: str | None, purpose: str) -> None:
    """计划表单的签发和撤销只管理执行令牌，独立服务账号操作可针对各自的登记、维护或执行用途。"""
    if origin is not None and purpose != "EXECUTION":
        raise Problem(
            422, "PLAN_TOKEN_PURPOSE_REQUIRED", "The plan token form only manages execution tokens"
        )


def validate_service_token_scope(
    purpose: str, operations: list[str] | None, plan_ids: list[str] | None
) -> None:
    """校验用途对应的操作与计划范围及重复项，已声明计划由调用方在当前写事务内核对工作区归属。"""
    maintenance = {
        "expired-leases/reap",
        "fixture-cleanups/reconcile",
        "capacity/reconcile",
        "artifacts/expire",
        "lifecycle/expire",
    }
    if (
        purpose not in SERVICE_TOKEN_PURPOSES
        or (purpose == "MAINTENANCE" and (not operations or not set(operations) <= maintenance))
        or (operations is not None and len(operations) != len(set(operations)))
        or (purpose == "RUNTIME_ENROLLMENT" and operations)
        or (purpose != "EXECUTION" and plan_ids)
        or (
            purpose == "EXECUTION"
            and (
                not operations
                or not set(operations) <= {"trigger", "read", "cancel"}
                or not plan_ids
                or len(plan_ids) > 50
                or len(plan_ids) != len(set(plan_ids))
            )
        )
    ):
        raise Problem(
            400, "INVALID_SERVICE_SCOPE", "Explicit bounded maintenance operations required"
        )
