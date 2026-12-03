"""The conversational agent app holds Django mappings for sessions, turns, tasks, and settings.

It also maps form receipts, all linked to workspace private history.
"""

from django.apps import AppConfig


class AgentConfig(AppConfig):
    """The agent app's registration identity covers session and task records.

    Routing uses agent-domain models to locate interaction receipts and history projections.
    """

    name = "srv.agent"
    label = "veriq_agent"
