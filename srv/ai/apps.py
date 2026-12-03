"""The model integration app registers providers and structured generation records.

Configuration endpoints and workspace generation history read the existing database tables through
them.
"""

from django.apps import AppConfig


class AiConfig(AppConfig):
    """Registration entry point for generation requests and model providers.

    Configuration and cost records belong to the model domain and stay separate from conversation
    task models.
    """

    name = "srv.ai"
    label = "veriq_ai"
