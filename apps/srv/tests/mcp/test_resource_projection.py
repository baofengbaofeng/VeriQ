"""资源内容投影遇到敏感文档时返回可用的受权编辑入口。"""

import pytest

from veriq_server.mcp_api.resources import _content_view


@pytest.mark.parametrize(
    "document",
    [
        {"kind": "DATASET", "document": {"source": {"kind": "HTTP", "url": "private"}}},
        {"kind": "FLOW", "document": {"headers": {"Authorization": "private"}}},
        {"kind": "FIXTURE", "document": {"value": "private"}},
    ],
)
def test_sensitive_contents_are_wholly_withheld(document):
    """完整替换需要完整正文，敏感文档只能选择平台编辑。"""
    url = "https://veriq.example/resources"
    assert _content_view(document, url) == {
        "contentStatus": "OMITTED_SENSITIVE",
        "resourceUrl": url,
    }


def test_environment_view_only_retains_role_keys():
    """选择测试环境所需角色可以公开，其余配置不进入模型上下文。"""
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
    """字节上限也适用于保留角色键的环境摘要。"""
    value = {
        "kind": "ENVIRONMENT",
        "document": {"roles": [{"roleKey": str(index)} for index in range(3600)]},
    }
    assert _content_view(value, "/resources/environments/one") == {
        "contentStatus": "OMITTED_SIZE",
        "resourceUrl": "/resources/environments/one",
    }
