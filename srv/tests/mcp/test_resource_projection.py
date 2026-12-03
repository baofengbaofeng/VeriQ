"""Verify that MCP returns an authorized edit entry point for sensitive documents.

Separately limit role keys and total returnable bytes for environment summaries.
"""

import pytest

from srv.mcp_api.resources import _content_view


@pytest.mark.parametrize(
    "document",
    [
        {"kind": "DATASET", "document": {"source": {"kind": "HTTP", "url": "private"}}},
        {"kind": "FLOW", "document": {"headers": {"Authorization": "private"}}},
        {"kind": "FIXTURE", "document": {"value": "private"}},
    ],
)
def test_sensitive_contents_are_wholly_withheld(document):
    """Verify item by item for datasets, flows, and fixtures that sensitive bodies are omitted entirely.

    Retain the platform edit entry point authorized employees can use.
    """
    url = "https://veriq.example/resources"
    assert _content_view(document, url) == {
        "contentStatus": "OMITTED_SENSITIVE",
        "resourceUrl": url,
    }


def test_environment_view_only_retains_role_keys():
    """Generate a summary from a sample document containing role credentials and environment addresses.

    Verify that the model receives only the role keys and entry point needed to select the environment.
    """
    content = {
        "kind": "ENVIRONMENT",
        "document": {
            "roles": [{"roleKey": "qa", "credential": "private"}],
            "baseUrl": "private",
        },
    }
    assert _content_view(content, "/resources/environments/one") == {
        "contentStatus": "OMITTED_SENSITIVE",
        "resourceUrl": "/resources/environments/one",
        "roleKeys": ["qa"],
    }


def test_over_budget_environment_does_not_project_an_unbounded_role_list():
    """Generate an environment with many role keys to exceed the response byte limit.

    Verify that the projection omits all roles while still returning a usable edit link.
    """
    value = {
        "kind": "ENVIRONMENT",
        "document": {"roles": [{"roleKey": str(index)} for index in range(3600)]},
    }
    assert _content_view(value, "/resources/environments/one") == {
        "contentStatus": "OMITTED_SIZE",
        "resourceUrl": "/resources/environments/one",
    }
