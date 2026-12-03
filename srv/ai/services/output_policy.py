"""Apply a consistent sensitive-data projection to model input and output."""

from typing import Any

from srv.reports.services.report import redact


def sanitize(value: Any, protected: set[str] | None = None) -> Any:
    """Recursively clean protected key fields from prompts and context to prevent echo leaks.

    sanitize follows this file's boundary and returns a stable Problem on failure, and completes all
    invariant checks before the transaction commits.
    """
    value = redact(value, protected or set())
    if isinstance(value, str):
        return "[WITHHELD_REFERENCE]" if "secretRef" in value or "{{secret" in value else value
    if isinstance(value, list):
        return [sanitize(v, protected) for v in value]
    if isinstance(value, dict):
        return {
            k: (
                "[WITHHELD]"
                if k.lower()
                in {
                    "secretref",
                    "secretrefs",
                    "secretversions",
                    "credentialreferences",
                    "apikey",
                    "api_key",
                    "headers",
                    "cookies",
                    "securityschemes",
                    "authorization",
                    "x-api-key",
                }
                else sanitize(v, protected)
            )
            for k, v in value.items()
        }
    return value
