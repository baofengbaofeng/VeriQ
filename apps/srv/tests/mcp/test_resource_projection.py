"""验证 MCP 对敏感文档返回受权编辑入口，对环境摘要另行限制角色键和可返回内容的总字节数。"""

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
    """针对数据集、流程和夹具逐项核对敏感正文完全省略，同时保留有权限的员工可以使用的平台编辑入口。"""
    url = "https://veriq.example/resources"
    assert _content_view(document, url) == {
        "contentStatus": "OMITTED_SENSITIVE",
        "resourceUrl": url,
    }


def test_environment_view_only_retains_role_keys():
    """从包含角色凭据及环境地址的示例文档生成摘要，核对模型只能获得选择环境所需的角色键和入口。"""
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
    """生成包含大量角色键的环境以超过响应字节上限，核对投影省略全部角色并仍返回可用编辑链接。"""
    value = {
        "kind": "ENVIRONMENT",
        "document": {"roles": [{"roleKey": str(index)} for index in range(3600)]},
    }
    assert _content_view(value, "/resources/environments/one") == {
        "contentStatus": "OMITTED_SIZE",
        "resourceUrl": "/resources/environments/one",
    }
