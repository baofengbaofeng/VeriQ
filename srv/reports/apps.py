"""The reports app registers persistence mappings for offline imports, uploads, and artifacts.

It keeps a clear data owner for report endpoints and physical cleanup.
"""

from django.apps import AppConfig


class ReportsConfig(AppConfig):
    """Report models use this app label for lookup.

    Upload records and artifact lifecycles are owned by the reports domain's persistence boundary.
    """

    name = "srv.reports"
    label = "veriq_reports"
