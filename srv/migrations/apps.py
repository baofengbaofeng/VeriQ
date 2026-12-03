"""Register an independent app label for MySQL physical migration.

Installation progress is maintained by Django's migration recorder.
"""

from django.apps import AppConfig


class PhysicalSchemaConfig(AppConfig):
    """Register release migrations under a fixed independent app label.

    Preventing the unmanaged models that map existing physical tables in each business domain from owning migration
    history.
    """

    name = "srv.migrations"
    label = "veriq_schema"
