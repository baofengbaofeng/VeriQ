"""Check the release baseline and public version identity through Django's version graph.

The release audit then verifies the actual migration source.
"""

from pathlib import Path

from django.db.migrations.loader import MigrationLoader

from srv.config.django_setup import setup_django
from tests.acceptance import comment_audit_support

_ROOT = Path(__file__).resolve().parents[2]
_MIGRATION_PATH = Path("srv/migrations/migrations/0001_initial.py")
_BASELINE = ("veriq_schema", "0001_initial")
repository_fixture = comment_audit_support.repository_fixture


def test_django_baseline_is_the_packaged_head_without_database_access() -> None:
    """Load the offline version graph through actual app registration.

    This ensures the sole installation baseline is also the official version read by readiness and migrations.
    """
    setup_django()
    from srv.persistence.schema_integrity import packaged_heads

    loader = MigrationLoader(None)
    assert loader.graph.root_nodes(_BASELINE[0]) == [_BASELINE]
    assert loader.graph.leaf_nodes(_BASELINE[0]) == [_BASELINE]
    assert loader.graph.forwards_plan(_BASELINE) == [_BASELINE]
    migration = loader.disk_migrations[_BASELINE]
    assert migration.initial is True
    assert migration.atomic is False
    assert migration.operations
    assert packaged_heads() == (".".join(_BASELINE),)


def test_migration_source_passes_prose_audit(repository: Path) -> None:
    """Send only the actually released baseline source into the release audit.

    Confirm it is counted and has no unsupported comment or explanation violations.
    """
    name = _MIGRATION_PATH.as_posix()
    migration_source = (_ROOT / _MIGRATION_PATH).read_text(encoding="utf-8")
    comment_audit_support.write_source(repository, name, migration_source)

    report = comment_audit_support.audit(repository)
    assert report["unsupportedPaths"] == []
    assert report["violations"] == []
    (entry,) = report["files"]
    assert entry["path"] == name
    assert entry["commentLines"] > 0 and entry["codeLines"] > 0
