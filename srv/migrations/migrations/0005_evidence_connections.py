# Django discovers this migration by its immutable, numerically prefixed name.
# pylint: disable=invalid-name
"""Add workspace-owned log and Git connections alongside legacy evidence settings."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.evidence_connections import install_evidence_connections
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.quality_evidence import QUALITY_EVIDENCE_NAME


class Migration(migrations.Migration):
    """Install the evidence connection inventory after the existing evidence migration."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, QUALITY_EVIDENCE_NAME)]
    operations = [migrations.RunPython(install_evidence_connections, atomic=False)]
