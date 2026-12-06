# Django discovers this migration by its immutable, numerically prefixed name.
# pylint: disable=invalid-name
"""Rename assertion resources without changing the released physical schema."""

from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.assertion_resource_kind import rename_assertion_resources
from srv.migrations.evidence_connections import EVIDENCE_CONNECTIONS_NAME
from srv.migrations.mysql_initial import APP_LABEL


class Migration(migrations.Migration):
    """Commit the assertion catalog updates and schema audit record together."""

    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, EVIDENCE_CONNECTIONS_NAME)]
    operations = [migrations.RunPython(rename_assertion_resources, atomic=True)]
