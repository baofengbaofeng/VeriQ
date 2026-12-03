"""Initialize the same Django registry in HTTP and standalone background commands.

Decoupling model loading from configuration and persistence flows.
"""

import os

import django
from django.apps import apps


def setup_django() -> None:
    """Initialize the Django app registry shared by production routes and maintenance commands.

    Repeated entries after apps are ready reuse the same registry.
    """
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "srv.config.django_settings")
    if not apps.ready:
        django.setup()
