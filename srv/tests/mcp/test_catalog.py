"""验证工具清单只能为已登记操作缩减参数和输出范围，目录不能覆盖业务操作声明的访问与变更策略。"""

from importlib import import_module

import pytest

from srv.mcp_api.assets import asset_operations
from srv.mcp_api.catalog import load_catalog, manifest_entries
from srv.config.settings import Settings


def build_catalog(effect="query", *, eligible=True, manifest_overrides=None, duplicate=False):
    """用已有 OpenAPI 操作名构造独立目录，并保留一个禁止公开的字段供输出投影验证。"""
    catalog = import_module("srv.mcp_api.catalog")
    domain = import_module("srv.mcp_api.operations")
    common = dict(
        operation_id="getWorkspace",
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
    )
    operation = (
        domain.OrmReadOperation(**common, read=lambda *_: {})
        if effect == "query"
        else domain.OrmQueueOperation(**common, enqueue=lambda *_: ({}, None))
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
    """请求经过工具清单投影的业务操作，核对内部字段在调用响应和对模型公开的结果结构中均不可读取。"""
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
    """分别向候选清单加入不符合授权规则的绑定，核对目录装载失败并返回对应绑定条件的错误说明。"""
    with pytest.raises(ValueError, match="(?i)" + error):
        build_catalog(**options)


@pytest.mark.parametrize("field", ["operationId", "approvalUrl"])
def test_approval_alias_retains_required_handoff_fields(field):
    """从已发布资产变更清单派生别名，分别移除审批链接或操作标识，核对目录拒绝无法进入可信审批流程的工具。"""
    settings = Settings(
        database_url="mysql://local:local@127.0.0.1:1/veriq",
        public_url="https://veriq.example.com",
        master_key="a" * 64,
        signing_key="b" * 64,
    )
    original = next(
        entry for entry in manifest_entries() if entry["name"] == "prepare_resource_change"
    )
    alias = {**original, "name": "prepare_asset_alias"}
    operations = asset_operations(settings)
    assert alias["name"] in load_catalog([alias], operations)
    alias["outputFields"] = [key for key in original["outputFields"] if key != field]
    with pytest.raises(ValueError, match="required output"):
        load_catalog([alias], operations)
