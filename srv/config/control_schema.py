"""Generate OpenAPI sub-documents from actual DRF routes, reusing the published operations, permissions.

Response envelopes.
"""

from copy import deepcopy
import re
from typing import Any, cast

from django.urls import URLPattern
from drf_spectacular.generators import SchemaGenerator
from drf_spectacular.openapi import AutoSchema
from drf_spectacular.plumbing import ComponentRegistry

from srv.core.validation import api_document

_PARAMETER = re.compile(r"\{[^{}]+\}")


def _published_paths() -> dict[str, str]:
    return {_PARAMETER.sub("{}", path): path for path in api_document()["paths"]}


class PublishedOperationSchema(AutoSchema):
    """DRF determines the actually reachable operations; the public shape, permissions.

    Naming come from the single contract.
    """

    def get_operation(
        self,
        path: str,
        path_regex: str,
        path_prefix: str,
        method: str,
        registry: ComponentRegistry,
    ) -> dict[str, Any]:
        published_path = _published_paths().get(_PARAMETER.sub("{}", path))
        if published_path is None:
            raise ValueError(f"Native DRF route is missing from the OpenAPI contract: {path}")
        operation = api_document()["paths"][published_path].get(method.lower())
        if operation is None:
            raise ValueError(
                f"Native DRF method is missing from the OpenAPI contract: {method} {path}"
            )
        return deepcopy(cast(dict[str, Any], operation))


def workspace_openapi(patterns: tuple[URLPattern, ...]) -> dict[str, Any]:
    """Generate OpenAPI for real workspace routes, restoring public parameter spelling.

    Carrying their referenced components.
    """
    # The schema generator lacks a typed public get_schema signature.
    generated = SchemaGenerator(patterns=list(patterns)).get_schema(public=True)  # type: ignore[no-untyped-call]
    path_names = _published_paths()
    published = deepcopy(api_document())
    published["paths"] = {
        path_names[_PARAMETER.sub("{}", path)]: operations
        for path, operations in generated["paths"].items()
    }
    return published
