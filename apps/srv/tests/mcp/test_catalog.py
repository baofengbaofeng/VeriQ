"""工具清单只能为已登记操作缩减参数和输出范围，变更策略由业务操作确定。"""

from importlib import import_module

import pytest


def build_catalog(effect="query", *, eligible=True, manifest_overrides=None, duplicate=False):
    """用已有 OpenAPI 操作名构造独立目录，并保留一个禁止公开的字段。"""
    catalog = import_module("veriq_server.mcp_api.catalog")
    domain = import_module("veriq_server.services.mcp_operations")
    operation = domain.BusinessOperation(
        operation_id="getWorkspace",
        effect=effect,
        input_schema={
            "type": "object",
            "properties": {"workspaceId": {"type": "string"}},
            "required": ["workspaceId"],
            "additionalProperties": False,
        },
        output_schema={
            "type": "object",
            "properties": {"id": {"type": "string"}, "internal": {"type": "string"}},
            "required": ["id", "internal"],
            "additionalProperties": False,
        },
        allowed_output_fields={"id"},
        mcp_eligible=eligible,
        authorize=None,
        execute=None,
    )
    manifest = {
        "name": "read_workspace",
        "description": "Read the chosen workspace",
        "operationId": "getWorkspace",
        "mode": "query",
        "contractVersion": 1,
        "inputs": ["workspaceId"],
        "outputFields": ["id"],
        **(manifest_overrides or {}),
    }
    return catalog.load_catalog([manifest, manifest] if duplicate else [manifest], [operation])


def test_manifest_projects_only_allowed_fields():
    """业务结果中的内部字段既不出现在响应，也不出现在公开结构中。"""
    tool = build_catalog()["read_workspace"]
    assert tool.project({"id": "alpha", "internal": "private"}) == {"id": "alpha"}
    assert tool.output_schema["type"] == "object"
    schema = tool.output_schema["oneOf"][0]["properties"]["data"]
    assert set(schema["properties"]) == {"id"}


@pytest.mark.parametrize(
    ("options", "error"),
    [
        ({"effect": "approval"}, "effect"),
        ({"eligible": False}, "eligible"),
        ({"manifest_overrides": {"operationId": "unregistered"}}, "registered"),
        ({"manifest_overrides": {"outputFields": ["id", "internal"]}}, "output"),
        ({"manifest_overrides": {"inputs": []}}, "required"),
        ({"manifest_overrides": {"contractVersion": 2}}, "version"),
        ({"duplicate": True}, "duplicate"),
    ],
)
def test_manifest_fails_closed_for_unapproved_binding(options, error):
    """任一未授权绑定均使新目录整体无效。"""
    with pytest.raises(ValueError, match="(?i)" + error):
        build_catalog(**options)
