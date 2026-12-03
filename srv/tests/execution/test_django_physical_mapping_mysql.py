"""Use real Django models on independent MySQL to verify the current migration's business identifiers.

Physical surrogate primary keys, and historical read semantics.
"""

from datetime import datetime
import json

from django.db import connections

from srv.accounts.auth.role_policy import RolePolicy
from srv.accounts.models import EmployeeRow, SessionRow
from srv.notifications.models import NotificationRow
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.schema_integrity import inspect_schema_integrity
from srv.resources.models import ResourceDraftRow
from srv.workspaces.models import MemberRow, WorkspaceRow

_USER = "1cb7f984-3528-43f0-b081-82df7306dea1"
_SESSION = "2db7f984-3528-43f0-b081-82df7306dea2"
_WORKSPACE = "3eb7f984-3528-43f0-b081-82df7306dea3"
_RESOURCE = "4fb7f984-3528-43f0-b081-82df7306dea4"
_EVENT = "5ab7f984-3528-43f0-b081-82df7306dea5"
_OTHER = "6bb7f984-3528-43f0-b081-82df7306dea6"
_POLICY = RolePolicy.load({}).storage()


async def test_native_models_read_frozen_schema_without_creating_tables(migrated_settings):
    """Write physical identifiers, composite relations, a long revision number.

    Explicit zeros directly into the database, then read by business identity with unmanaged models.
    """
    alias = orm_alias(migrated_settings)

    def verify() -> None:
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO veriq_users(id,business_id,email) VALUES "
                "(101,%s,'map@example.test'),(102,%s,'other-map@example.test')",
                (_USER, _OTHER),
            )
            cursor.execute(
                "INSERT INTO veriq_user_sessions(business_id,user_id,token_hash,expires_at) "
                "VALUES (%s,%s,%s,'2035-01-01 00:00:00.123456')",
                (_SESSION, _USER, "0" * 64),
            )
            cursor.execute(
                "INSERT INTO veriq_workspaces(id,business_id,`key`,role_policy,created_at,created_by) "
                "VALUES (201,%s,'djangomap',CAST(%s AS JSON),'2025-01-01 00:00:00.123456',%s)",
                (_WORKSPACE, json.dumps(_POLICY), f"USER:{_USER}"),
            )
            cursor.execute(
                "INSERT INTO veriq_workspace_members(workspace_id,user_id,role,status) VALUES (%s,%s,'OWNER','ACTIVE')",
                (_WORKSPACE, _USER),
            )
            cursor.execute(
                "INSERT INTO veriq_resources(business_id,workspace_id,kind) VALUES (%s,%s,'ELEMENT_CATALOG')",
                (_RESOURCE, _WORKSPACE),
            )
            cursor.execute(
                "INSERT INTO veriq_resource_drafts("
                "resource_id,workspace_id,last_editor_user_id,revision,document_json) "
                "VALUES (%s,%s,%s,4294967296,JSON_OBJECT('fixture',true))",
                (_RESOURCE, _WORKSPACE, _USER),
            )
            cursor.execute(
                "INSERT INTO veriq_notification_events(business_id,workspace_id,kind,subject_id,payload) "
                "VALUES (%s,%s,'AGENT_REPLY',%s,JSON_OBJECT())",
                (_EVENT, _WORKSPACE, _RESOURCE),
            )
            cursor.execute(
                "INSERT INTO veriq_notifications(business_id,event_id,user_id,has_sequence,sequence) "
                "VALUES ('notice-absent',%s,%s,0,0),('notice-zero',%s,%s,1,0)",
                (_EVENT, _USER, _EVENT, _OTHER),
            )
            cursor.execute("SET SESSION TRANSACTION READ ONLY")
        member = MemberRow.objects.using(alias).select_related("user").get(workspace_id=_WORKSPACE)
        assert (member.role, member.status, member.user_id) == ("OWNER", "ACTIVE", _USER)
        assert member.user.pk == EmployeeRow.objects.using(alias).get(business_id=_USER).pk == 101
        session = SessionRow.objects.using(alias).get(business_id=_SESSION)
        assert session.user_id == _USER and session.expires_at == datetime(
            2035, 1, 1, microsecond=123456
        )
        workspace = WorkspaceRow.objects.using(alias).get(business_id=_WORKSPACE)
        assert workspace.pk == 201 and workspace.role_policy == _POLICY
        assert workspace.created_at == datetime(2025, 1, 1, microsecond=123456)
        draft = ResourceDraftRow.objects.using(alias).get(
            resource_id=_RESOURCE, workspace_id=_WORKSPACE
        )
        assert draft.revision == 2**32 and draft.document_json == {"fixture": True}
        notices = NotificationRow.objects.using(alias).order_by("business_id")
        assert list(notices.values_list("has_sequence", "sequence")) == [(False, 0), (True, 0)]
        assert not inspect_schema_integrity(connection)

    await run_orm_connection(alias, verify)
