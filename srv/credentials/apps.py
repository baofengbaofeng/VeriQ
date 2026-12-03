"""The credentials app registers key references, credential versions, and auth adapters in Django; actual encryption.

Decryption continue through the domain service.
"""

from django.apps import AppConfig


class CredentialsConfig(AppConfig):
    """The Django app label for credential models, used by database mappings.

    Route references to locate table metadata and current version records.
    """

    name = "srv.credentials"
    label = "veriq_credentials"
