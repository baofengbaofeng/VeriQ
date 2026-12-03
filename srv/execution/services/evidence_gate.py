"""正式执行门禁综合 Attempt 结果、激活溯源与当前 Runtime 信任/绑定/请求者是否仍有效，本模块注释描述其专属不变量与失败语
义。activation_provenance 固化 formalEligible；

凭据投递事后吊销会追加失败原因。
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, NamedTuple



if TYPE_CHECKING:
    from srv.execution.models import AttemptRow


def gate(
    outcome: str | None, provenance: dict[str, Any] | None, *, current: bool = True
) -> dict[str, Any]:
    """汇总结果、执行溯源和当前资格，列出未通过门禁的原因。"""
    reasons = []
    if outcome != "PASSED":
        reasons.append("OUTCOME_NOT_PASSED")
    if not provenance:
        reasons.append("EXECUTION_PROVENANCE_UNKNOWN")
    elif not provenance.get("formalEligible"):
        reasons.append("EXECUTION_NOT_FORMAL")
    if not current:
        reasons.append("CURRENT_RUNTIME_AUTHORITY_REVOKED")
    return {"passed": not reasons, "reasons": reasons}




class RuntimeAuthority(NamedTuple):
    """分别记录本次派发资格与凭据投递许可，使每次尝试可以按自己冻结的凭据要求解释同一份设备绑定。"""

    current: bool
    allow_delivery: bool


type ReportAuthorities = dict[tuple[str, str], RuntimeAuthority]




def current_gate(attempt: AttemptRow, authority: RuntimeAuthority) -> dict[str, Any]:
    """使用本次读取的权威资格和绑定投递许可，按每个 Attempt 自己的冻结溯源计算当前门禁。"""
    result = gate(attempt.outcome, attempt.execution_provenance, current=authority.current)
    provenance = attempt.execution_provenance or {}
    # required 表示快照钉死了密钥引用，并不臆造运行时一定使用过这些密钥。缺少该字段区分的旧快照，保守沿用当时捕获的
    # credentialDeliveryAllowed 作为 required。
    required = provenance.get(
        "credentialDeliveryRequired", provenance.get("credentialDeliveryAllowed", False)
    )
    if required and provenance.get("credentialDeliveryAllowed") and not authority.allow_delivery:
        result["passed"] = False
        result["reasons"].append("CREDENTIAL_DELIVERY_APPROVAL_REVOKED")
    return result
