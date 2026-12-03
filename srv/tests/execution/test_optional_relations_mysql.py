"""Verify actual zero values, empty relations.

Workspace-scoped optional references through the current MySQL tables, checks, and derived relations.
"""

from datetime import datetime

from django.db import DatabaseError, connections
import pytest

from srv.accounts.models import EmployeeRow
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.optional_values import ABSENT_TIME


async def test_current_schema_enforces_optional_relationships(migrated_settings):
    """Write synthetic domain data into a Django-migrated empty database, verifying real database behavior for absence.

    Zero values, witnesses, and frozen-relation violations.
    """
    alias = orm_alias(migrated_settings)
    observed = datetime(2025, 6, 12, 9, 20, 35, 123456)

    def inspect_optional_relations() -> None:
        with connections[alias].cursor() as cursor:

            def scalar(sql):
                cursor.execute(sql)
                return cursor.fetchone()[0]

            def rejects(sql):
                with pytest.raises(DatabaseError):
                    cursor.execute(sql)

            cursor.execute(
                "INSERT INTO veriq_users(business_id,email) VALUES ('user','user@example.invalid')"
            )
            cursor.execute(
                "INSERT INTO veriq_workspaces(business_id,`key`) VALUES ('space','space'),('other','other')"
            )
            cursor.execute(
                "INSERT INTO veriq_runtimes(business_id,owner_user_id,has_owner_user_id,capabilities) "
                "VALUES ('runtime','user',1,JSON_OBJECT())"
            )
            cursor.execute(
                "INSERT INTO veriq_notification_events(business_id,workspace_id,kind,subject_id,payload) "
                "VALUES ('event1','space','AGENT_REPLY','s1',JSON_OBJECT()),"
                "('event2','space','AGENT_REPLY','s2',JSON_OBJECT())"
            )
            cursor.execute(
                "INSERT INTO veriq_notifications(business_id,event_id,user_id) "
                "VALUES ('n1','event1','user'),('n2','event2','user')"
            )
            employee = EmployeeRow.objects.using(alias).get(business_id="user")
            assert (employee.has_oauth_revoked_before, employee.oauth_revoked_before) == (
                False,
                ABSENT_TIME,
            )
            assert (
                EmployeeRow.objects.using(alias)
                .filter(business_id="user")
                .update(has_oauth_revoked_before=True, oauth_revoked_before=observed)
                == 1
            )
            employee.refresh_from_db(using=alias)
            assert (employee.has_oauth_revoked_before, employee.oauth_revoked_before) == (
                True,
                observed,
            )
            assert (
                EmployeeRow.objects.using(alias)
                .filter(business_id="user")
                .update(has_oauth_revoked_before=False, oauth_revoked_before=ABSENT_TIME)
                == 1
            )
            employee.refresh_from_db(using=alias)
            assert (employee.has_oauth_revoked_before, employee.oauth_revoked_before) == (
                False,
                ABSENT_TIME,
            )

            assert scalar("SELECT COUNT(*) FROM veriq_runtime_user_owners") == 1
            assert scalar("SELECT COUNT(*) FROM veriq_notification_deliveries") == 0
            assert (
                scalar(
                    "SELECT COUNT(*) FROM veriq_notifications WHERE has_sequence=0 AND sequence=0"
                )
                == 2
            )
            rejects("UPDATE veriq_runtimes SET owner_user_id='',has_owner_user_id=0")
            rejects(
                "UPDATE veriq_runtimes SET owner_service_account_id='s',has_owner_service_account_id=1"
            )
            rejects("UPDATE veriq_runtimes SET owner_user_id='missing'")
            rejects("DELETE FROM veriq_runtime_user_owners")
            rejects("UPDATE veriq_runtime_user_owners SET owner_user_id='missing'")
            rejects("UPDATE veriq_runtime_user_owners SET owner_user_id=CONCAT(owner_user_id, ' ')")
            assert scalar("SELECT owner_user_id FROM veriq_runtimes") == "user"

            rejects("UPDATE veriq_notifications SET has_read_at=1 WHERE business_id='n1'")
            cursor.execute(
                "UPDATE veriq_notifications SET has_sequence=1, sequence=0 WHERE business_id='n1'"
            )
            rejects(
                "UPDATE veriq_notifications SET has_sequence=1, sequence=0 WHERE business_id='n2'"
            )
            cursor.execute(
                "UPDATE veriq_notifications SET read_at=CURRENT_TIMESTAMP(6), has_read_at=1 WHERE business_id='n1'"
            )
            assert scalar("SELECT COUNT(*) FROM veriq_notification_reads") == 1
            rejects("DELETE FROM veriq_notification_deliveries")
            cursor.execute("UPDATE veriq_notifications SET sequence=12 WHERE business_id='n1'")
            assert scalar("SELECT sequence FROM veriq_notification_reads") == 12
            cursor.execute("DELETE FROM veriq_notifications WHERE business_id='n1'")
            assert scalar("SELECT COUNT(*) FROM veriq_notification_reads") == 0
            assert scalar("SELECT COUNT(*) FROM veriq_notification_deliveries") == 0

            cursor.execute(
                "INSERT INTO veriq_artifacts (workspace_id,sha256,content,has_content) "
                "VALUES ('space','snap',X'',1),('space','absent',X'',0)"
            )
            assert (
                scalar(
                    "SELECT COUNT(*) FROM veriq_artifacts WHERE has_content=1 AND OCTET_LENGTH(content)=0"
                )
                == 1
            )
            cursor.execute(
                "INSERT INTO veriq_runs (business_id,workspace_id,initiator_user_id,snapshot_hash,idempotency_key) "
                "VALUES ('r1','space','user','snap','key1'),('r2','space','user','snap','key2')"
            )
            cursor.execute(
                "INSERT INTO veriq_execution_plans (business_id,workspace_id,initiator_user_id,selection) "
                "VALUES ('p1','space','user',JSON_OBJECT()),('p2','other','user',JSON_OBJECT())"
            )
            plan = (
                "UPDATE veriq_runs SET has_plan_id=1,has_plan_sequence=1,has_plan_revision=1,"
                "plan_sequence=0,plan_revision=1,plan_id="
            )
            rejects(plan + "'p2' WHERE business_id='r1'")
            cursor.execute(plan + "'p1' WHERE business_id='r1'")
            rejects(plan + "'p1' WHERE business_id='r2'")
            assert scalar("SELECT COUNT(*) FROM veriq_run_plans") == 1
            cursor.execute(
                "INSERT INTO veriq_jobs (business_id,workspace_id,kind,snapshot_hash,manifest_hash,"
                "required_capabilities,initiator_user_id) VALUES "
                "('j1','space','VALIDATE','snap','snap',JSON_OBJECT(),'user'),"
                "('j2','space','VALIDATE','snap','snap',JSON_OBJECT(),'user')"
            )
            active_key = (
                "UPDATE veriq_jobs SET validation_key='v',has_validation_key=1 WHERE business_id="
            )
            cursor.execute(active_key + "'j1'")
            rejects(active_key + "'j2'")
            cursor.execute(
                "UPDATE veriq_jobs SET validation_key='',has_validation_key=0 WHERE business_id='j1'"
            )
            cursor.execute(active_key + "'j2'")
            assert scalar("SELECT COUNT(*) FROM veriq_job_validation_keys") == 1
            rejects("UPDATE veriq_jobs SET has_server_compile_expires_at=1 WHERE business_id='j1'")
            cursor.execute(
                "UPDATE veriq_jobs SET state='RUNNING',has_server_compile_expires_at=1,"
                "server_compile_expires_at=CURRENT_TIMESTAMP(6),has_server_compilation_id=1,"
                "server_compilation_id='compiler' WHERE business_id='j1'"
            )
            rejects("UPDATE veriq_jobs SET state='FINISHED' WHERE business_id='j1'")
            cursor.execute(
                "INSERT INTO veriq_case_executions (business_id,workspace_id,run_id,case_version_id,"
                "candidate_version_id,has_candidate_version_id,source_snapshot_hash,provenance) "
                "VALUES ('c1','space','r1','candidate','candidate',1,'snap',JSON_OBJECT())"
            )
            rejects("UPDATE veriq_case_executions SET has_published_case_version_id=1")
            rejects("UPDATE veriq_case_executions SET case_version_id='other'")
            rejects(
                "UPDATE veriq_case_executions SET has_candidate_version_id=0,candidate_version_id='',"
                "has_published_case_version_id=1,published_case_version_id='unknown',case_version_id='unknown'"
            )

    await run_orm_connection(alias, inspect_optional_relations)
