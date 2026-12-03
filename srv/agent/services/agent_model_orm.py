"""在当前工作区读取 Agent 的模型选择，专用配置优先并在只配置默认模型时按同一策略复核。"""

from srv.agent.models import AgentSettingsRow
from srv.ai.models import AiProviderRow
from srv.ai.services.provider_orm import enabled_model_provider
from srv.config.settings import Settings
from srv.core.problem import Problem


def resolve_agent_model(alias: str, workspace_id: str, settings: Settings) -> AiProviderRow:
    """在调用方的当前事务检查模型选择、供应商启用状态及运营方出口许可，供模型预留和发送检查复用。"""
    selected = ""
    row = AgentSettingsRow.objects.using(alias).filter(workspace_id=workspace_id).first()
    if row is not None:
        selected = (row.agent_provider_id if row.has_agent_provider_id else "") or (
            row.default_provider_id if row.has_default_provider_id else ""
        )
    if not selected:
        raise Problem(409, "AGENT_PROVIDER_UNCONFIGURED", "No conversation Provider is configured")
    return enabled_model_provider(alias, workspace_id, selected, settings)
