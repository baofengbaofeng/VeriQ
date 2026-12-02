"""在独立 MySQL 从真实迁移头验证 Django 只读投影和命名物理外键。"""

import asyncio
import json
import os
from pathlib import Path
import sys

import pytest
from sqlalchemy import text
from sqlalchemy.engine import make_url

from veriq_server.auth.role_policy import RolePolicy
from veriq_server.migrate import migrate
from veriq_server.schema_integrity import _head_shapes
from veriq_server.settings import Settings

_USER = "1cb7f984-3528-43f0-b081-82df7306dea1"
_SESSION = "2db7f984-3528-43f0-b081-82df7306dea2"
_WORKSPACE = "3eb7f984-3528-43f0-b081-82df7306dea3"
_RESOURCE = "4fb7f984-3528-43f0-b081-82df7306dea4"
_EVENT = "5ab7f984-3528-43f0-b081-82df7306dea5"
_OTHER = "6bb7f984-3528-43f0-b081-82df7306dea6"
_POLICY = RolePolicy.load({}).storage()


async def test_django_reads_existing_0041_without_creating_tables(
    migration_database, site_environment
):
    pytest.importorskip("django")
    pytest.importorskip("MySQLdb")
    settings = Settings(
        database_url=site_environment["mysql_dsn"],
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    await migrate(settings)
    rows = [
        (
            "INSERT INTO veriq_users(id, business_id, email) VALUES (101, :user, 'map@example.test')",
            {"user": _USER},
        ),
        (
            "INSERT INTO veriq_user_sessions(business_id, user_id, token_hash, expires_at) "
            "VALUES (:session, :user, :token, '2035-01-01 00:00:00.123456')",
            {"session": _SESSION, "user": _USER, "token": "0" * 64},
        ),
        (
            "INSERT INTO veriq_workspaces(id, business_id, `key`, role_policy, created_at, created_by) "
            "VALUES (201, :workspace, 'djangomap', CAST(:policy AS JSON), "
            "'2025-01-01 00:00:00.123456', :actor)",
            {"workspace": _WORKSPACE, "policy": json.dumps(_POLICY), "actor": f"USER:{_USER}"},
        ),
        (
            "INSERT INTO veriq_workspace_members(workspace_id, user_id, role, status) "
            "VALUES (:workspace, :user, 'OWNER', 'ACTIVE')",
            {"workspace": _WORKSPACE, "user": _USER},
        ),
        (
            "INSERT INTO veriq_resources(business_id, workspace_id, kind) "
            "VALUES (:resource, :workspace, 'ELEMENT_CATALOG')",
            {"resource": _RESOURCE, "workspace": _WORKSPACE},
        ),
        (
            "INSERT INTO veriq_resource_drafts"
            "(resource_id, workspace_id, last_editor_user_id, revision, document_json) "
            "VALUES (:resource, :workspace, :user, 4294967296, JSON_OBJECT('fixture', true))",
            {"resource": _RESOURCE, "workspace": _WORKSPACE, "user": _USER},
        ),
        (
            "INSERT INTO veriq_notification_events(business_id, workspace_id, kind, subject_id, payload) "
            "VALUES (:event, :workspace, 'AGENT_REPLY', :resource, JSON_OBJECT())",
            {"event": _EVENT, "workspace": _WORKSPACE, "resource": _RESOURCE},
        ),
        (
            "INSERT INTO veriq_notifications(business_id, event_id, user_id, has_sequence, sequence) "
            "VALUES ('notice-absent', :event, :user, 0, 0), ('notice-zero', :event, :other, 1, 0)",
            {"event": _EVENT, "user": _USER, "other": _OTHER},
        ),
    ]
    await migration_database.execute(
        text(
            "INSERT INTO veriq_users(business_id, email) VALUES (:other, 'other-map@example.test')"
        ),
        {"other": _OTHER},
    )
    for statement, data in rows:
        await migration_database.execute(text(statement), data)
    await migration_database.commit()

    env = os.environ.copy()
    env.pop("DJANGO_SETTINGS_MODULE", None)
    env["VERIQ_TEST_DJANGO_0041_URL"] = settings.database_url.get_secret_value()
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-B",
        str(Path(__file__).resolve()),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
    )
    try:
        _, error = await asyncio.wait_for(process.communicate(), timeout=30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode == 0, error.decode("utf-8", errors="replace")


def _verify_projections():
    # 新进程隔离 Django 设置和应用注册表，已启用的 pytest-django 候选设置不会被重写。
    import django
    from django.conf import settings
    from django.db import DEFAULT_DB_ALIAS, connection, connections, models

    url = make_url(os.environ["VERIQ_TEST_DJANGO_0041_URL"])
    settings.configure(
        INSTALLED_APPS=[],
        DATABASES={
            DEFAULT_DB_ALIAS: {
                "ENGINE": "django.db.backends.mysql",
                "NAME": url.database,
                "USER": url.username,
                "PASSWORD": url.password or "",
                "HOST": url.host,
                "PORT": url.port,
                "OPTIONS": {"init_command": "SET SESSION TRANSACTION READ ONLY"},
            }
        },
        USE_TZ=True,
        TIME_ZONE="UTC",
    )
    django.setup()

    from veriq_server.native_control import orm_alias

    native = connections[
        orm_alias(
            Settings(
                database_url=os.environ["VERIQ_TEST_DJANGO_0041_URL"],
                public_url="http://127.0.0.1:18889",
                master_key="a" * 64,
                signing_key="b" * 64,
                environment="development",
            )
        )
    ]
    try:
        with native.cursor() as cursor:
            cursor.execute("SELECT @@SESSION.foreign_key_checks")
            assert cursor.fetchone() == (1,)
    finally:
        native.close()

    class Projection(models.Model):
        id = models.BigAutoField(primary_key=True)

        class Meta:
            abstract = True
            managed = False
            app_label = "physical_contract_test"

    class WorkspaceRow(Projection):
        business_id = models.CharField(max_length=36, unique=True)
        role_policy = models.JSONField()
        created_at = models.DateTimeField()
        created_by = models.CharField(max_length=96)

        class Meta(Projection.Meta):
            db_table = "veriq_workspaces"

    class UserRow(Projection):
        business_id = models.CharField(max_length=36, unique=True)
        email = models.CharField(max_length=254)

        class Meta(Projection.Meta):
            db_table = "veriq_users"

    class SessionRow(Projection):
        business_id = models.CharField(max_length=36)
        token_hash = models.CharField(max_length=64)
        expires_at = models.DateTimeField()
        user = models.ForeignKey(
            UserRow, to_field="business_id", db_constraint=False, on_delete=models.DO_NOTHING
        )

        class Meta(Projection.Meta):
            db_table = "veriq_user_sessions"

    class MemberRow(Projection):
        workspace = models.ForeignKey(
            WorkspaceRow, to_field="business_id", db_constraint=False, on_delete=models.DO_NOTHING
        )
        user = models.ForeignKey(
            UserRow, to_field="business_id", db_constraint=False, on_delete=models.DO_NOTHING
        )
        role = models.CharField(max_length=16)
        status = models.CharField(max_length=16)

        class Meta(Projection.Meta):
            db_table = "veriq_workspace_members"

    class DraftRow(Projection):
        resource_id = models.CharField(max_length=36)
        workspace_id = models.CharField(max_length=36)
        last_editor_user_id = models.CharField(max_length=36)
        revision = models.BigIntegerField()
        document_json = models.JSONField()

        class Meta(Projection.Meta):
            db_table = "veriq_resource_drafts"

    class NotificationRow(Projection):
        business_id = models.CharField(max_length=36)
        user_id = models.CharField(max_length=36)
        sequence = models.BigIntegerField()
        has_sequence = models.BooleanField()

        class Meta(Projection.Meta):
            db_table = "veriq_notifications"

    with connection.cursor() as cursor:
        cursor.execute("SELECT @@session.transaction_read_only")
        assert cursor.fetchone() == (1,)
        expected, _ = _head_shapes()
        assert set(connection.introspection.table_names(cursor)) == set(expected)
        cursor.execute(
            "SELECT COUNT(*) FROM information_schema.referential_constraints "
            "WHERE constraint_schema=DATABASE()"
        )
        assert cursor.fetchone() == (136,)
        keys = connection.introspection.get_constraints(cursor, MemberRow._meta.db_table)
        assert keys["PRIMARY"]["columns"] == ["id"]
        assert any(
            spec["unique"] and spec["columns"] == ["workspace_id", "user_id"]
            for spec in keys.values()
        )
        description = connection.introspection.get_table_description(
            cursor, WorkspaceRow._meta.db_table
        )
        assert {"created_at", "updated_at", "created_by", "updated_by"} <= {
            column.name for column in description
        }
    # Django 的默认 UUIDField 在 MySQL 会用无连字符值作查询条件，现存业务 UUID 需保留原字符串。
    assert models.UUIDField().get_db_prep_value(_WORKSPACE, connection) == _WORKSPACE.replace(
        "-", ""
    )

    try:
        workspace = WorkspaceRow.objects.get(business_id=_WORKSPACE)
        assert (workspace.pk, workspace.role_policy, workspace.created_by) == (
            201,
            _POLICY,
            f"USER:{_USER}",
        )
        assert workspace.created_at.isoformat() == "2025-01-01T00:00:00.123456+00:00"
        member = MemberRow.objects.select_related("user", "workspace").get(
            user_id=_USER, workspace_id=_WORKSPACE, status="ACTIVE"
        )
        assert (member.role, member.user.pk, member.workspace.pk) == ("OWNER", 101, 201)
        session = SessionRow.objects.select_related("user").get(business_id=_SESSION)
        assert (session.user.business_id, session.token_hash, session.expires_at.microsecond) == (
            _USER,
            "0" * 64,
            123456,
        )
        draft = DraftRow.objects.get(workspace_id=_WORKSPACE, resource_id=_RESOURCE)
        assert (draft.last_editor_user_id, draft.revision, draft.document_json) == (
            _USER,
            2**32,
            {"fixture": True},
        )
        assert list(
            NotificationRow.objects.filter(sequence=0)
            .order_by("business_id")
            .values_list("business_id", "has_sequence")
        ) == [("notice-absent", False), ("notice-zero", True)]
    finally:
        connection.close()


if __name__ == "__main__":
    _verify_projections()
