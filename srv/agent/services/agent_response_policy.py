"""Constrain final model output with shared contracts and fixed language rules."""

import re
from functools import cache
from typing import Any

from srv.agent.services.agent_capabilities import CAPABILITY_IDS
from srv.agent.services.agent_context import UUID_IN_TEXT
from srv.agent.services.resource_proposal import resource_model_schema
from srv.core.contracts import _schema

REPORT_TERMS = (
    "status",
    "progress",
    "result",
    "report",
    "what happened",
    "结果",
    "进度",
    "状态",
    "报告",
)
EXPECTED_RESULTS = re.compile(r"\bexpected\s+(?:test\s+)?results?\b|预期结果")
PLANNING_REQUEST = re.compile(
    r"^(?:please\s+)?(?:plan|propose|draft|design|write|create|refine|rename|revise|update)\b"
    r"|^(?:请)?(?:(?:给|为).{1,24})?(?:制定|拟定|设计|修改|调整|补充)"
)
REPORT_ACTION = re.compile(
    r"\b(?:show|view|check|read|open|inspect|get|fetch)\s+"
    r"(?:(?:me|the|current|actual|latest|run|test|its)\s+)*(?:status|progress|results?|reports?)\b"
    r"|(?:查看|查询|打开|显示)(?:当前|最新|这次|该|本次)?(?:运行)?(?:状态|进度|结果|报告)"
)
REPORT_DETAIL = re.compile(
    r"\b(?:diagnos\w*|failure|assertions?|attempts?|evidence|gate reasons?)\b"
    r"|失败原因|诊断|断言|尝试|证据|门禁",
    re.I,
)
REPORT_ANALYSIS = re.compile(
    r"\b(?:suggest|recommend|explain why)\b|\b(?:what to investigate|evidence gaps?)\b"
    r"|(?:给出|提出|提供|列出).{0,12}(?:建议|假设|排查项)|(?:尚不能|无法)判断",
    re.I,
)
RUN_REQUEST = re.compile(
    r"^(?:please\s+)?(?:run|rerun|launch|start|trigger|execute|cancel)\s+"
    r"(?!(?:[0-9a-f-]{36}\s+)?(?:status|progress|results?|reports?)\b)"
    r"|^(?:请帮我|请|帮我)?(?:运行|重跑|启动|触发|执行|取消|跑一轮)(?!状态|进度|结果|报告)",
    re.I,
)


def asks_for_report(text: str) -> bool:
    """Expected results belong to test design and must not trigger reports.

    Explicit planning words do not change intent due to a report topic, but naming or explicitly
    reading a run report still takes the authorized-facts path.
    """
    prompt = EXPECTED_RESULTS.sub("", text.casefold()).strip()
    if not any(word in prompt for word in REPORT_TERMS):
        return False
    return bool(
        not PLANNING_REQUEST.search(prompt)
        or UUID_IN_TEXT.search(prompt)
        or REPORT_ACTION.search(prompt)
    )


@cache
def agent_response_schema() -> dict[str, Any]:
    """Model deltas and the final public preview share field constraints.

    An existing baseline may omit unchanged options; server-held old values are never accepted.
    """
    defs = _schema()["$defs"]
    plan = defs["AgentPlanPreview"]
    by_case, by_suite = defs["AgentRunSelection"]["oneOf"]
    save, trigger, once = defs["AgentProposal"]["oneOf"][:3]
    save_fields = {k: v for k, v in save["properties"].items() if k != "previousPlan"}
    selection_patch = {
        "type": "object",
        "properties": {**by_case["properties"], **by_suite["properties"]},
        "additionalProperties": False,
        "not": {"required": ["caseVersionIds", "suiteVersionId"]},
    }
    # New-create and update field sets derive from the same versioned contract; a new plan has no
    # server baseline, so it still requires full configuration and cannot carry a revision.
    create = {
        "type": "object",
        "additionalProperties": False,
        "required": ["type", "plan"],
        "properties": {
            "type": save_fields["type"],
            "plan": {**plan, "not": {"required": ["revision"]}},
        },
    }
    edit = {
        "type": "object",
        "additionalProperties": False,
        "required": ["type", "planId", "plan"],
        "properties": {**save_fields, "plan": {**plan, "required": ["revision"]}},
    }
    based_once = {
        **once,
        "required": ["type", "selection", "planId", "planRevision"],
        "properties": {**once["properties"], "selection": selection_patch},
    }
    direct_once = {**once, "not": {"required": ["planId"]}}
    subset = {
        k: defs[k]
        for k in ("AgentRunSelection", "Browser", "Id", "Key", "AgentConfigurableResourceKind")
    }
    plan_choices = [create, edit, trigger, based_once, direct_once]
    subset["DraftPlanProposal"] = {"oneOf": plan_choices}
    subset["AgentResourceDraftProposal"] = resource_model_schema()
    subset["AgentResourceBatchProposal"] = defs["AgentResourceBatchProposal"]
    subset["DraftProposal"] = {
        "oneOf": [
            *plan_choices,
            {"$ref": "#/$defs/AgentResourceDraftProposal"},
            {"$ref": "#/$defs/AgentResourceBatchProposal"},
            *defs["AgentDraftOperations"]["oneOf"],
        ]
    }
    return {
        "type": "object",
        "required": ["reply"],
        "additionalProperties": False,
        "properties": {
            "reply": {"type": "string", "minLength": 1, "maxLength": 12000},
            "proposal": {"$ref": "#/$defs/DraftProposal"},
            "relatedRunId": {"$ref": "#/$defs/Id"},
            "workspaceForm": {
                "type": "object",
                "properties": {"capability": {"enum": list(CAPABILITY_IDS)}},
                "required": ["capability"],
                "additionalProperties": False,
            },
        },
        "$defs": subset,
    }
