# Django discovers this migration by its immutable, numerically prefixed name.
# pylint: disable=invalid-name
"""Raise the output limit in existing AI provider configurations."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.defect_attachments import DEFECT_ATTACHMENTS_NAME
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.provider_output_limit import raise_provider_output_limit


class Migration(migrations.Migration):
    """Commit the output configuration and schema audit record in one transaction."""

    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, DEFECT_ATTACHMENTS_NAME)]
    operations = [migrations.RunPython(raise_provider_output_limit, atomic=True)]
