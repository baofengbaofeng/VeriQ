"""The historical bundle registration app preserves the database mapping of archived manifests.

Providing records for still-supported compatibility bundle queries and historical input.
"""

from django.apps import AppConfig


class BundlesConfig(AppConfig):
    """The historical bundle app configuration marks ownership of existing archive records.

    Letting compatibility interfaces obtain model metadata through Django.
    """

    name = "srv.bundles"
    label = "veriq_bundles"
