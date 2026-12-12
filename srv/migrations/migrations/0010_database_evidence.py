# Django discovers this migration by its immutable, numerically prefixed name.
# pylint: disable=invalid-name
"""Extend workspace connections and persist database observations."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.database_evidence import install_database_evidence
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.provider_output_limit import PROVIDER_OUTPUT_NAME


class Migration(migrations.Migration):
    """Extend the verified schema after the provider output limit migration."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, PROVIDER_OUTPUT_NAME)]
    operations = [migrations.RunPython(install_database_evidence, atomic=False)]
