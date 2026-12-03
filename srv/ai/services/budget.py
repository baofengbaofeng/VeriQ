"""统一模型调用和供应商目录使用的费用计算与公开预算投影。"""

from decimal import ROUND_CEILING, Decimal
from typing import Any


def micros(value: Any) -> int:
    """将价格输入规范为微单位整数，拒绝非有限或非法数值，micros 遵守本文件边界，失败返回稳定 Problem，
    并在事务提交前完成全部不变量检查。
    """
    return int((Decimal(str(value)) * 1000000).to_integral_value(rounding=ROUND_CEILING))


def provider_budget(month: str, limit: int, used: int, held: int) -> dict[str, Any]:
    """公开按配置估算的月用量和已预留金额，将微单位转为 API 的美元数值。"""
    return {
        "month": month,
        "estimatedUsedUsd": used / 1000000,
        "heldUsd": held / 1000000,
        "availableUsd": max(0, limit - used - held) / 1000000,
        "pricingBasis": "CONFIGURED_ESTIMATE",
    }


def priced(input_tokens: int, output_tokens: int, prices: dict[str, Any]) -> int:
    """按输入输出 token 数量与单价计算费用微单位，priced 遵守本文件边界，失败返回稳定 Problem，
    并在事务提交前完成全部不变量检查。
    """
    return int(
        (
            Decimal(input_tokens) * Decimal(str(prices["inputUsdPerMillion"]))
            + Decimal(output_tokens) * Decimal(str(prices["outputUsdPerMillion"]))
        ).to_integral_value(rounding=ROUND_CEILING)
    )
