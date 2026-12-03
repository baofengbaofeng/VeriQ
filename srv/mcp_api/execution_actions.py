"""按操作类型登记计划与 Run 的审批绑定，并限定动作专有参数、预览字段和成功回执的可公开范围。"""

from srv.core.contracts import _schema
from srv.mcp_api.execution_operations import (
    ExecutionActions,
    authorize_execution,
    execution_access,
)
from srv.mcp_api.operations import OrmApprovalOperation, OrmApprovalPolicy, JsonObject
from srv.config.settings import Settings
from srv.core.validation import api_document
from srv.mcp_api.approvals import APPROVAL_PREVIEW_SCHEMA
from srv.mcp_api.queries import IDENTIFIER, WORKSPACE, object_schema

_STRING = {"type": "string"}
_REVISION = {"type": "integer", "minimum": 1, "maximum": 2147483646}

type _Action = tuple[str, str, JsonObject, tuple[str, ...]]


def _inline(value: object) -> object:
    """展开 OpenAPI 子结构中的文档引用，使独立发布的 MCP 工具参数无需同时装载整份接口文档。"""
    if isinstance(value, dict):
        if "$ref" in value:
            name = value["$ref"].rsplit("/", 1)[-1]
            return {"type": "object"} if name == "JsonObject" else _schema()["$defs"][name]
        return {key: _inline(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_inline(item) for item in value]
    return value


def _properties(name: str) -> JsonObject:
    raw = api_document()["components"]["schemas"][name]["properties"]
    data = _inline(raw)
    assert isinstance(data, dict)
    return data


def _array(schema: JsonObject, *, maximum: int) -> JsonObject:
    return {**schema, "minItems": 1, "maxItems": maximum, "uniqueItems": True}


def _run_selection_schema() -> JsonObject:
    selected = _properties("RunCreate")
    for field, maximum in (
        ("caseVersionIds", 1000),
        ("roleKeys", 32),
        ("browsers", 3),
        ("runtimeIds", 20),
    ):
        selected[field] = _array(selected[field], maximum=maximum)
    return {
        **object_schema(selected, ("environmentVersionId", "roleKeys", "browsers", "runtimeIds")),
        "oneOf": [
            {"required": [key]}
            for key in ("caseVersionIds", "suiteVersionId", "draftValidationJobId")
        ],
    }


def _execution_actions() -> list[_Action]:
    plan = _properties("ExecutionPlanWrite")
    plan.pop("revision")
    plan_schema = object_schema(plan, tuple(k for k in plan if k != "variables"))
    target = {"planId": IDENTIFIER, "revision": _REVISION}
    return [
        ("createExecutionPlan", "CREATE_PLAN", {"plan": plan_schema}, ("plan",)),
        ("updateExecutionPlan", "UPDATE_PLAN", {**target, "plan": plan_schema}, (*target, "plan")),
        ("deleteExecutionPlan", "ARCHIVE_PLAN", target, tuple(target)),
        (
            "triggerExecutionPlan",
            "TRIGGER_PLAN",
            {**target, **_properties("TriggerRequest")},
            tuple(target),
        ),
        ("createRun", "RUN_ONCE", {"selection": _run_selection_schema()}, ("selection",)),
        (
            "cancelRun",
            "CANCEL_RUN",
            {
                "runId": IDENTIFIER,
                "reason": {**_STRING, "minLength": 1, "maxLength": 500},
            },
            ("runId", "reason"),
        ),
    ]


def _combined_action_schema(choices: list[_Action]) -> JsonObject:
    options = {field: schema for _, _, fields, _ in choices for field, schema in fields.items()}
    cases = [
        {
            "properties": {"action": {"const": action}},
            "required": list(required),
            "propertyNames": {"enum": ["workspaceId", "action", "clientRequestId", *properties]},
        }
        for _, action, properties, required in choices
    ]
    return {
        **object_schema(
            {**WORKSPACE, "action": {"enum": [choice[1] for choice in choices]}, **options},
            ("workspaceId", "action"),
        ),
        "oneOf": cases,
    }


def execution_action_operations(settings: Settings) -> list[OrmApprovalOperation]:
    """为执行计划和运行操作绑定同一审批策略，并同时发布按动作区分的组合入口及各独立操作的参数契约。"""
    service = ExecutionActions(settings)
    choices = _execution_actions()
    receipt = {
        "planId": IDENTIFIER,
        "revision": _REVISION,
        "archived": {"type": "boolean"},
        "runId": IDENTIFIER,
        "statusUrl": _STRING,
        "reportUrl": _STRING,
        "state": _STRING,
        "outcome": _schema()["$defs"]["Outcome"],
        "reason": _STRING,
        "decision": {"enum": ["ENQUEUED", "REUSED", "SKIPPED"]},
    }
    policy = OrmApprovalPolicy(
        authorize=authorize_execution,
        execute=service.execute,
        preview=service.preview,
        is_current=service.is_current,
        access=execution_access,
        receipt_schema={
            **object_schema(receipt),
            "oneOf": [
                {"required": ["planId", "revision", "archived"]},
                {"required": ["runId", "state", "reportUrl"]},
            ],
        },
    )
    operations = []
    for index, (operation_id, action, fields, required) in enumerate(choices):
        if index == 0:
            inputs = _combined_action_schema(choices)
        else:
            inputs = object_schema(
                {**WORKSPACE, "action": {"const": action}, **fields},
                ("workspaceId", "action", *required),
            )
        operations.append(
            OrmApprovalOperation(
                operation_id=operation_id,
                input_schema=inputs,
                output_schema=APPROVAL_PREVIEW_SCHEMA,
                allowed_output_fields=frozenset(APPROVAL_PREVIEW_SCHEMA["properties"]),
                mcp_eligible=True,
                approval=policy,
            )
        )
    return operations
