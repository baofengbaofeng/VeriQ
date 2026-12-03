"""把模型可推荐的表单限制在已实现的产品界面；当前空间授权只决定是否交付入口，真正写入仍由领域表单确认。"""


from srv.accounts.auth.authorization import Permission
from srv.agent.services.tool_contract import AgentTool, ToolHandler
from srv.core.problem import Problem

# 写入类表单必须在可写空间内打开；只读报告、个人收件箱及本机保留期另有各自的数据范围和最终检查。
_FORMS = {
    "ENVIRONMENT": (Permission.MANAGE_ENVIRONMENT, True),
    "FIXTURE": (Permission.EDIT, True),
    "HTTP_DATASET": (Permission.EDIT, True),
    "AUTH_CREDENTIALS": (Permission.MANAGE_ENVIRONMENT, True),
    "DEVICE_ACCESS": (Permission.EXECUTE, True),
    "DEVICE_CREDENTIAL_DELIVERY": (Permission.MANAGE_ENVIRONMENT, True),
    "CI_PLAN_TOKENS": (Permission.MANAGE_WORKSPACE, True),
    "WORKSPACE_MEMBERS": (Permission.MANAGE_MEMBERS, True),
    "AI_PROVIDERS": (Permission.MANAGE_WORKSPACE, True),
    "NOTIFICATION_INBOX": (Permission.VIEW, False),
    "WORKSPACE_ARCHIVE": (Permission.OWNERSHIP, True),
    "REPORT_EVIDENCE": (Permission.MANAGE_ENVIRONMENT, False),
    "WORKSPACE_AUDIT": (Permission.VIEW, False),
    "LOCAL_RETENTION": (Permission.VIEW, False),
}
CAPABILITY_IDS = tuple(_FORMS)


def workspace_form_rule(capability: str, *, opening: bool) -> tuple[Permission, bool]:
    """按登记的表单能力解析必需工作区权限，打开会写入的表单时还要求工作区处于可写状态。"""
    if not isinstance(capability, str) or capability not in _FORMS:
        raise Problem(422, "AGENT_CAPABILITY_INVALID", "Select a supported workspace form")
    permission, writable = _FORMS[capability]
    return permission, opening and writable


def workspace_form_payload(workspace_id: str, capability: str) -> dict[str, str]:
    """根据已校验的工作区与能力生成统一表单入口数据，供新建轮次和已授权的历史表单重新打开。"""
    return {
        "type": "OPEN_WORKSPACE_FORM",
        "workspaceId": workspace_id,
        "capability": capability,
    }




def workspace_form_tool(handler: ToolHandler) -> AgentTool:
    """向两个模型协议注册同一只读操作，敏感输入只在原生领域表单中填写，签发令牌和下载均须另外授权。"""
    return AgentTool(
        name="open_workspace_form_v1",
        description=(
            "Offer one existing employee form; this does not perform an action. Use for environment "
            "versions, fixture definitions, connected HTTP datasets, credential versions/bindings, "
            "device approval/sharing or credential delivery, CI plan tokens, members, provider budgets, "
            "personal notifications, workspace archive, restricted report evidence, workspace audit, "
            "or this device's local retention settings. Never request credentials or a URL."
        ),
        parameters={
            "type": "object",
            "properties": {"capability": {"type": "string", "enum": list(CAPABILITY_IDS)}},
            "required": ["capability"],
            "additionalProperties": False,
        },
        permission=Permission.VIEW,
        handler=handler,
        result_kind="workspace_form",
    )
