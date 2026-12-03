"""通过 Django 的版本图核对发行基线和公共版本标识，并让发布审计验证实际迁移源码。"""

from pathlib import Path

from django.db.migrations.loader import MigrationLoader

from srv.config.django_setup import setup_django
from tests.acceptance import comment_audit_support

_ROOT = Path(__file__).resolve().parents[2]
_MIGRATION_PATH = Path("srv/migrations/migrations/0001_initial.py")
_BASELINE = ("veriq_schema", "0001_initial")
repository_fixture = comment_audit_support.repository_fixture


def test_django_baseline_is_the_packaged_head_without_database_access() -> None:
    """使用实际应用注册加载离线版本图，确保唯一安装基线也是就绪和迁移读取的正式版本。"""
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
    """只将实际发行的基线源码送入发布审计，确认它被纳入统计且没有不受支持的注释或说明违规。"""
    name = _MIGRATION_PATH.as_posix()
    migration_source = (_ROOT / _MIGRATION_PATH).read_text(encoding="utf-8")
    comment_audit_support.write_source(repository, name, migration_source)

    report = comment_audit_support.audit(repository)
    assert report["unsupportedPaths"] == []
    assert report["violations"] == []
    (entry,) = report["files"]
    assert entry["path"] == name
    assert entry["commentLines"] > 0 and entry["codeLines"] > 0
