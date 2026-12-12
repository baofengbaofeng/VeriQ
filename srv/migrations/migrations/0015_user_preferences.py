# pylint: disable=invalid-name
"""Store display and sorting preferences for employees."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.user_preferences import install_preferences
from srv.migrations.requirement_parsing import PARSING_NAME


class Migration(migrations.Migration):
    """Install the employee preferences table."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, PARSING_NAME)]
    operations = [migrations.RunPython(install_preferences, atomic=False)]
