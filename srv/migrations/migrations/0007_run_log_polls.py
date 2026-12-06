# Django discovers this migration by its immutable, numerically prefixed name.
# pylint: disable=invalid-name
"""Coordinate automatic log polling for each workspace run across service replicas."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.assertion_resource_kind import ASSERTION_KIND_NAME
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.run_log_polls import install_run_log_polls


class Migration(migrations.Migration):
    """Install the run log polling table after the assertion-kind data migration."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, ASSERTION_KIND_NAME)]
    operations = [migrations.RunPython(install_run_log_polls, atomic=False)]
