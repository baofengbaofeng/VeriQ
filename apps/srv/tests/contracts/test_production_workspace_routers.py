"""验证生产 DRF 路由与生成的 OpenAPI 子文档，共享已发布的路径、方法和操作定义。"""

from importlib import import_module
from types import ModuleType
from uuid import uuid4

import django
from django.conf import settings
from django.db.backends.base.base import BaseDatabaseWrapper
from django.urls import Resolver404, resolve
import factory
import pytest
from veriq_server.validation import api_document


class _NestedIdentifiers(factory.DictFactory):
    workspace_id = factory.LazyFunction(lambda: str(uuid4()))
    user_id = factory.LazyFunction(lambda: str(uuid4()))


@pytest.fixture(name="production_workspace_routes")
def _production_workspace_routes(monkeypatch):
    """以控制面 Django 设置装配生产路由，避免在测试发现时读取 DRF 配置。"""
    if not settings.configured:
        monkeypatch.setenv("DJANGO_SETTINGS_MODULE", "veriq_server.control_django_settings")
        django.setup()
    return import_module("veriq_server.control_routers")


def test_production_workspace_router_matches_nested_callback(request, production_workspace_routes):
    """检查嵌套路由的匹配参数和生产实际回调，公开 URL 保持无尾部斜杠。"""
    urlconf = ModuleType("veriq_workspace_router_test")
    urlconf.urlpatterns = production_workspace_routes.workspace_router_patterns()
    request.getfixturevalue("settings").ROOT_URLCONF = urlconf
    identifiers = _NestedIdentifiers()
    nested = f"/api/v1/workspaces/{identifiers['workspace_id']}/members/{identifiers['user_id']}"
    member = resolve(nested)
    assert member.kwargs == identifiers
    assert member.func.actions == {"put": "update", "delete": "destroy"}
    views = production_workspace_routes.workspace_router_views()
    assert views["member", "PUT"] is member.func
    assert views["member", "DELETE"] is member.func
    with pytest.raises(Resolver404):
        resolve(nested + "/")


def test_workspace_openapi_matches_published_operations(monkeypatch, production_workspace_routes):
    """生成的原生工作区操作保持公开契约形状，调用过程无需访问数据库。"""
    prefix = "/api/v1/workspaces"
    paths = {
        prefix,
        f"{prefix}/{{workspaceId}}",
        f"{prefix}/{{workspaceId}}/role-policy",
        f"{prefix}/{{workspaceId}}/members",
        f"{prefix}/{{workspaceId}}/members/{{userId}}",
        f"{prefix}/{{workspaceId}}/invitations",
        f"{prefix}/{{workspaceId}}/invitations/{{invitationId}}",
        f"{prefix}/{{workspaceId}}/audit",
        "/api/v1/auth/invitations/accept",
    }

    def fail_if_connected(_):
        pytest.fail("OpenAPI generation attempted to connect to the database")

    monkeypatch.setattr(BaseDatabaseWrapper, "connect", fail_if_connected)
    generator = import_module("veriq_server.control_schema")
    schema = generator.workspace_openapi(production_workspace_routes.workspace_router_patterns())
    published = api_document()
    assert schema["paths"] == {path: published["paths"][path] for path in paths}
    assert schema["openapi"] == published["openapi"]
    assert schema["components"] == published["components"]
