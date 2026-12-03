"""Read the Agent model selection in the current workspace.

The dedicated configuration takes priority; when only the default model is configured, the same
policy verifies it.
"""

from srv.agent.models import AgentSettingsRow
from srv.ai.models import AiProviderRow
from srv.ai.services.provider_orm import enabled_model_provider
from srv.config.settings import Settings
from srv.core.problem import Problem


def resolve_agent_model(alias: str, workspace_id: str, settings: Settings) -> AiProviderRow:
    """Check the model selection, provider enabled state, and operator egress permission.

    The check runs in the caller's current transaction and is reused by model reservation and send
    checks.
    """
    selected = ""
    row = AgentSettingsRow.objects.using(alias).filter(workspace_id=workspace_id).first()
    if row is not None:
        selected = (row.agent_provider_id if row.has_agent_provider_id else "") or (
            row.default_provider_id if row.has_default_provider_id else ""
        )
    if not selected:
        raise Problem(409, "AGENT_PROVIDER_UNCONFIGURED", "No conversation Provider is configured")
    return enabled_model_provider(alias, workspace_id, selected, settings)
