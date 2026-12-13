# Django identifies this migration by its ordered numeric module prefix.
# pylint: disable=invalid-name
"""Add a display title to each requirement revision."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.requirement_batch_originals import BATCH_NAME
from srv.migrations.requirement_revision_title import install_revision_title


class Migration(migrations.Migration):
    """Upgrade the immutable requirement document table."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, BATCH_NAME)]
    operations = [migrations.RunPython(install_revision_title, atomic=False)]
