"""由实际 DRF 路由生成 OpenAPI 子文档，沿用已发布的操作、权限和响应信封。"""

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
    """DRF 决定实际可访问的操作，公开形状、权限与命名从唯一契约读取。"""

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
    """生成真实工作区路由的 OpenAPI，恢复公开参数拼写并携带其引用组件。"""
    generated = SchemaGenerator(patterns=list(patterns)).get_schema(public=True)  # type: ignore[no-untyped-call]
    path_names = _published_paths()
    published = deepcopy(api_document())
    published["paths"] = {
        path_names[_PARAMETER.sub("{}", path)]: operations
        for path, operations in generated["paths"].items()
    }
    return published
