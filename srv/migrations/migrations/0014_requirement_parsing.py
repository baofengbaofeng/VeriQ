# Django identifies this migration by its ordered numeric module prefix.
# pylint: disable=invalid-name
"""Store parsed and edited text for a requirement revision."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.requirement_parsing import install_parsing
from srv.migrations.requirement_revision_title import TITLE_NAME


class Migration(migrations.Migration):
    """Install the parsing state table for requirement revisions."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, TITLE_NAME)]
    operations = [migrations.RunPython(install_parsing, atomic=False)]
