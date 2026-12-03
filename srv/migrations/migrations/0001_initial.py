"""Create the complete physical structure of the first Django release in an empty dedicated MySQL database.

Current runtime models continue to register as unmanaged.
"""

# Django's migration graph registers and sorts by numbered module names; this filename is also the fixed migration
# identifier referenced by deployed database records.
# pylint: disable=invalid-name
from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.bootstrap import install_mysql_schema


class Migration(migrations.Migration):
    """Confirm initialization with Django's forward migration recorder.

    MySQL DDL that commits implicitly is protected by verifiable progress.
    """

    initial = True
    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = []
    operations = [migrations.RunPython(install_mysql_schema, atomic=False)]
