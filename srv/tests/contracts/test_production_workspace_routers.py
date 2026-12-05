"""Verify production DRF routes and the generated OpenAPI sub-document against the published paths, methods.

Operation definitions.
"""

from importlib import import_module
from types import ModuleType
from uuid import uuid4

import django
from django.conf import settings
from django.db.backends.base.base import BaseDatabaseWrapper
from django.urls import Resolver404, resolve
import factory
import pytest
from srv.core.validation import api_document


class _NestedIdentifiers(factory.DictFactory):
    workspace_id = factory.LazyFunction(lambda: str(uuid4()))
    user_id = factory.LazyFunction(lambda: str(uuid4()))


@pytest.fixture(name="production_workspace_routes")
def _production_workspace_routes(monkeypatch):
    """Assemble production routes with the control-plane Django settings.

    This avoids reading DRF configuration during test discovery.
    """
    if not settings.configured:
        monkeypatch.setenv("DJANGO_SETTINGS_MODULE", "srv.config.django_settings")
        django.setup()
    return import_module("srv.workspaces.control_routers")


def test_production_workspace_router_matches_nested_callback(request, production_workspace_routes):
    """Check the matched parameters and actual production callback of nested routes.

    Public URLs keep no trailing slash.
    """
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
    """The generated native workspace operations keep the public contract shape.

    The call does not need database access.
    """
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
        f"{prefix}/{{workspaceId}}/audit/options",
        "/api/v1/auth/invitations/accept",
    }

    def fail_if_connected(_):
        pytest.fail("OpenAPI generation attempted to connect to the database")

    monkeypatch.setattr(BaseDatabaseWrapper, "connect", fail_if_connected)
    generator = import_module("srv.config.control_schema")
    schema = generator.workspace_openapi(production_workspace_routes.workspace_router_patterns())
    published = api_document()
    assert schema["paths"] == {path: published["paths"][path] for path in paths}
    assert schema["openapi"] == published["openapi"]
    assert schema["components"] == published["components"]
