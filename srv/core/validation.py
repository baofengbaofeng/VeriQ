"""OpenAPI component validation: parse the document from source YAML or the packaged _openapi.json.

Bind the platform-v1 schema to reuse Id/Timestamp formats.

The runtime control plane does not depend on Node; editable installs read repository contracts, while wheel installs
read the packaged OpenAPI/schema. validate_api resolves $ref by component name; validation failures are raised by
jsonschema and mapped by callers to 400-level request errors.
"""

import json
from functools import lru_cache
from pathlib import Path
from importlib.resources import files
from typing import Any, cast
from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

from srv.core.contracts import (
    _FastValidator,
    _JSON_VALUE_BRANCHES as _JSON_VALUE_BRANCHES,
    _TABLE_ROW_SCHEMA as _TABLE_ROW_SCHEMA,
)

_FORMAT_CHECKER = FormatChecker()


@_FORMAT_CHECKER.checks("email", raises=ValidationError)
def _is_email(value: object) -> bool:
    """Validate the complete address with the same rules as the Django service."""
    if isinstance(value, str):
        validate_email(value)
    return True


@lru_cache
def api_document() -> dict[str, Any]:
    """Lazily load the OpenAPI document: prefer the source-tree platform.yaml.

    Otherwise use the _openapi.json inside the wheel.
    """
    source = Path(__file__).resolve().parents[2] / "packages/contracts/openapi/platform.yaml"
    return cast(
        dict[str, Any],
        json.loads(
            source.read_text(encoding="utf-8")
            if source.exists()
            else files("srv").joinpath("_openapi.json").read_text(encoding="utf-8")
        ),
    )


@lru_cache(maxsize=1)
def _schema_registry() -> Registry[Any]:
    """Load the authoritative contract from the source tree or the installed package per process.

    All components share one read-only registry to resolve cross-document structural references.
    """
    doc = api_document()
    # External Id/Timestamp references reuse the canonical definitions in the platform contract, so API body validation
    # uses the same identifier and time rules as existing validators and configuration loading.
    schema_path = (
        Path(__file__).resolve().parents[2] / "packages/contracts/schemas/platform-v1.schema.json"
    )
    if schema_path.exists():
        canonical = json.loads(schema_path.read_text(encoding="utf-8"))
    else:
        canonical = json.loads(
            files("srv").joinpath("_schemas/platform-v1.schema.json").read_text(encoding="utf-8")
        )
    uri = "https://veriq.local/openapi/platform.yaml"
    return Registry().with_resources(
        [
            (
                uri,
                Resource.from_contents(
                    {"$schema": "https://json-schema.org/draft/2020-12/schema", **doc}
                ),
            ),
            (
                "https://veriq.local/schemas/platform-v1.schema.json",
                Resource.from_contents(canonical),
            ),
        ]
    )


@lru_cache(maxsize=None)
def _component_validator(name: str) -> Draft202012Validator:
    """Component names are specified by server routes; the same component reuses its validator within a process.

    Is rebuilt after a process restart when a new contract is deployed.
    """
    return _FastValidator(
        {"$ref": "https://veriq.local/openapi/platform.yaml#/components/schemas/" + name},
        registry=_schema_registry(),
        format_checker=_FORMAT_CHECKER,
    )


def validate_api(name: str, value: Any) -> None:
    """Validate the actual incoming request or response for each call.

    Failures still raise the original validation exception, from which handlers generate the corresponding request
    error.
    """
    _component_validator(name).validate(value)
