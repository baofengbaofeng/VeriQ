"""按 action 注册计划与 Run 的审批操作。"""

from ..contracts import _schema
from ..services.mcp_execution_operations import ExecutionActions, authorize_execution
from ..services.mcp_operations import ApprovalPolicy, BusinessOperation, JsonObject
from ..settings import Settings
from ..validation import api_document
from .approvals import APPROVAL_PREVIEW_SCHEMA
from .queries import IDENTIFIER, WORKSPACE, object_schema

_STRING = {"type": "string"}
_REVISION = {"type": "integer", "minimum": 1, "maximum": 2147483646}


def _inline(value: object) -> object:
    """执行参数复用当前 OpenAPI 子结构并保留 MCP 独立引用。"""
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


def execution_action_operations(settings: Settings) -> list[BusinessOperation]:
    service = ExecutionActions(settings)
    plan = _properties("ExecutionPlanWrite")
    plan.pop("revision")
    plan_schema = object_schema(plan, tuple(k for k in plan if k != "variables"))
    selected = _properties("RunCreate")
    for field, maximum in (
        ("caseVersionIds", 1000),
        ("roleKeys", 32),
        ("browsers", 3),
        ("runtimeIds", 20),
    ):
        selected[field] = _array(selected[field], maximum=maximum)
    selection = {
        **object_schema(selected, ("environmentVersionId", "roleKeys", "browsers", "runtimeIds")),
        "oneOf": [
            {"required": [key]}
            for key in ("caseVersionIds", "suiteVersionId", "draftValidationJobId")
        ],
    }
    target = {"planId": IDENTIFIER, "revision": _REVISION}
    trigger = _properties("TriggerRequest")
    choices = [
        ("createExecutionPlan", "CREATE_PLAN", {"plan": plan_schema}, ("plan",)),
        ("updateExecutionPlan", "UPDATE_PLAN", {**target, "plan": plan_schema}, (*target, "plan")),
        ("deleteExecutionPlan", "ARCHIVE_PLAN", target, tuple(target)),
        ("triggerExecutionPlan", "TRIGGER_PLAN", {**target, **trigger}, tuple(target)),
        ("createRun", "RUN_ONCE", {"selection": selection}, ("selection",)),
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
    options = {field: schema for _, _, fields, _ in choices for field, schema in fields.items()}
    cases = [
        {
            "properties": {"action": {"const": action}},
            "required": list(required),
            "propertyNames": {"enum": ["workspaceId", "action", "clientRequestId", *properties]},
        }
        for _, action, properties, required in choices
    ]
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
    policy = ApprovalPolicy(
        preview=service.preview,
        is_current=service.is_current,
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
            inputs = {
                **object_schema(
                    {**WORKSPACE, "action": {"enum": [c[1] for c in choices]}, **options},
                    ("workspaceId", "action"),
                ),
                "oneOf": cases,
            }
        else:
            inputs = object_schema(
                {**WORKSPACE, "action": {"const": action}, **fields},
                ("workspaceId", "action", *required),
            )
        operations.append(
            BusinessOperation(
                operation_id=operation_id,
                effect="approval",
                input_schema=inputs,
                output_schema=APPROVAL_PREVIEW_SCHEMA,
                allowed_output_fields=frozenset(APPROVAL_PREVIEW_SCHEMA["properties"]),
                authorize=authorize_execution,
                execute=service.execute,
                mcp_eligible=True,
                approval=policy,
            )
        )
    return operations
