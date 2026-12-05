"""Register the quality domain's unmanaged persistence models."""

from django.apps import AppConfig


class QualityConfig(AppConfig):
    """Load manual execution and defect records for each installation."""

    name = "srv.quality"
