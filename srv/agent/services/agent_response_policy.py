"""以共享契约和固定语言规则约束模型最终输出。"""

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
RUN_REQUEST = re.compile(
    r"^(?:please\s+)?(?:run|rerun|launch|start|trigger|execute|cancel)\s+"
    r"(?!(?:[0-9a-f-]{36}\s+)?(?:status|progress|results?|reports?)\b)"
    r"|^(?:请帮我|请|帮我)?(?:运行|重跑|启动|触发|执行|取消|跑一轮)(?!状态|进度|结果|报告)",
    re.I,
)


def asks_for_report(text: str) -> bool:
    """预期结果属于测试设计；明确的规划词不因报告主题而改变意图，但点名或明确读取运行报告仍走授权事实路径。"""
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
    """模型看到的增量与最终公开预览共享字段约束，已有基准允许少填未变选项，服务器持有的旧值永不接收。"""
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
    # 新建与更新的字段集合由同一个版本化契约派生；新计划没有服务端基准，故仍要求完整配置且不可附带修订。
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
