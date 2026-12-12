# Django discovers this migration by its immutable, numerically prefixed name.
# pylint: disable=invalid-name
"""Store original attachments with domain-specific ownership."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.attachment_originals import install_attachment_originals
from srv.migrations.database_evidence import DATABASE_EVIDENCE_NAME
from srv.migrations.mysql_initial import APP_LABEL


class Migration(migrations.Migration):
    """Install shared original storage after the database evidence migration."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, DATABASE_EVIDENCE_NAME)]
    operations = [migrations.RunPython(install_attachment_originals, atomic=False)]
