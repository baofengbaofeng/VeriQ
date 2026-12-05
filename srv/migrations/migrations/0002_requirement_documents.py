"""Add the persistent requirement document history to the frozen initial schema."""

# The numeric filename matches the Django migration identifier stored by every installation.
# pylint: disable=invalid-name
from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.mysql_initial import APP_LABEL, INITIAL_NAME
from srv.migrations.requirement_documents import install_requirements


class Migration(migrations.Migration):
    """Run the additive MySQL upgrade with validation around the DDL boundary."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, INITIAL_NAME)]
    operations = [migrations.RunPython(install_requirements, atomic=False)]
