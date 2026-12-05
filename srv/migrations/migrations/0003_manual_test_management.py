"""Add manual execution, step result, and defect storage without changing automated runs."""

# The numeric Django migration identifier is recorded by the installed database framework.
# pylint: disable=invalid-name
from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.manual_test_management import install_manual_tests
from srv.migrations.mysql_initial import APP_LABEL
from srv.migrations.requirement_documents import REQUIREMENTS_NAME


class Migration(migrations.Migration):
    """Create bounded manual test tables after the requirement traceability release."""

    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = [(APP_LABEL, REQUIREMENTS_NAME)]
    operations = [migrations.RunPython(install_manual_tests, atomic=False)]
