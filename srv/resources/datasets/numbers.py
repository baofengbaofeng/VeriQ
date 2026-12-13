"""Decimal spelling checks shared by dataset writes over HTTP and MCP."""

from decimal import Decimal, InvalidOperation
from math import isfinite


def dataset_decimal(text: str) -> float:
    """Accept equivalent decimal spellings only when the stored float preserves the value.

    Compare the shortest round-trip spelling instead of the exact binary expansion so ordinary
    decimals such as 0.1 remain valid. JSON integer tokens are already parsed exactly by Python.
    """
    value = float(text)
    try:
        if isfinite(value) and Decimal(text) == Decimal(str(value)):
            return value
    except InvalidOperation:
        # Exponents outside Decimal's representation cannot be compared reliably.
        pass
    raise ValueError("Dataset number loses precision")
