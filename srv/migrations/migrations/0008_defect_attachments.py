# Django discovers this migration by its immutable, numerically prefixed name.
# pylint: disable=invalid-name
"""Add a private attachment relation without rewriting existing test defects."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.defect_attachments import install_defect_attachments
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.run_log_polls import RUN_LOG_POLLS_NAME


class Migration(migrations.Migration):
    """Install defect attachments after the Run polling migration."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, RUN_LOG_POLLS_NAME)]
    operations = [migrations.RunPython(install_defect_attachments, atomic=False)]
