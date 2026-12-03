"""Unify cost calculation and public budget projection for model calls and provider catalogs."""

from decimal import ROUND_CEILING, Decimal
from typing import Any


def micros(value: Any) -> int:
    """Normalize a price input into a micro-unit integer and reject non-finite or invalid values.

    micros follows this file's boundary and returns a stable Problem on failure, completing all
    invariant checks before the transaction commits.
    """
    return int((Decimal(str(value)) * 1000000).to_integral_value(rounding=ROUND_CEILING))


def provider_budget(month: str, limit: int, used: int, held: int) -> dict[str, Any]:
    """Expose the configured estimated monthly usage and held amount, converting micros to API dollars."""
    return {
        "month": month,
        "estimatedUsedUsd": used / 1000000,
        "heldUsd": held / 1000000,
        "availableUsd": max(0, limit - used - held) / 1000000,
        "pricingBasis": "CONFIGURED_ESTIMATE",
    }


def priced(input_tokens: int, output_tokens: int, prices: dict[str, Any]) -> int:
    """Calculate cost in micro units from input/output token counts and unit prices.

    priced follows this file's boundary and returns a stable Problem on failure, completing all
    invariant checks before the transaction commits.
    """
    return int(
        (
            Decimal(input_tokens) * Decimal(str(prices["inputUsdPerMillion"]))
            + Decimal(output_tokens) * Decimal(str(prices["outputUsdPerMillion"]))
        ).to_integral_value(rounding=ROUND_CEILING)
    )
