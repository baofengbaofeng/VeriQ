"""Add workspace evidence sources and run system log evidence."""

# The numeric Django migration identifier is recorded by the installed database framework.
# pylint: disable=invalid-name
from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.manual_test_management import MANUAL_NAME
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.quality_evidence import install_quality_evidence


class Migration(migrations.Migration):
    """Create the two evidence tables after manual test management."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, MANUAL_NAME)]
    operations = [migrations.RunPython(install_quality_evidence, atomic=False)]
