# Django identifies this migration by its ordered numeric module prefix.
# pylint: disable=invalid-name
"""Allow one requirement revision to retain multiple source originals."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.attachment_originals import ORIGINALS_NAME
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.requirement_batch_originals import install_batch_originals


class Migration(migrations.Migration):
    """Upgrade the index on the immutable revision owner."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, ORIGINALS_NAME)]
    operations = [migrations.RunPython(install_batch_originals, atomic=False)]
