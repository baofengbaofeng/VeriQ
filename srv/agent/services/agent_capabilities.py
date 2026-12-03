"""Restrict model-recommendable forms to implemented product interfaces.

Current workspace authorization only decides whether to deliver the entry point; actual writes are
still confirmed by the domain form.
"""


from srv.accounts.auth.authorization import Permission
from srv.agent.services.tool_contract import AgentTool, ToolHandler
from srv.core.problem import Problem

# Write forms must open in a writable workspace; read-only reports, personal inboxes, and local
# retention each have their own data scope and final checks.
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
    """Resolve the required workspace permission from the registered form capability.

    Opening a form that writes also requires the workspace to be writable.
    """
    if not isinstance(capability, str) or capability not in _FORMS:
        raise Problem(422, "AGENT_CAPABILITY_INVALID", "Select a supported workspace form")
    permission, writable = _FORMS[capability]
    return permission, opening and writable


def workspace_form_payload(workspace_id: str, capability: str) -> dict[str, str]:
    """Generate unified form entry data from the validated workspace and capability.

    It serves new turns and the reopening of authorized historical forms.
    """
    return {
        "type": "OPEN_WORKSPACE_FORM",
        "workspaceId": workspace_id,
        "capability": capability,
    }




def workspace_form_tool(handler: ToolHandler) -> AgentTool:
    """Register the same read-only operation with both model protocols.

    Sensitive input is only entered in native domain forms, and token issuance and downloads require
    separate authorization.
    """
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
