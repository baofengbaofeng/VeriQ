"""Verify business UUIDs, database-generated physical primary keys.

Trusted audit attribution through production HTTP and native Django writes.
"""

from uuid import UUID

from django.db import connections
from test_auth import login, setup

from srv.operations.audit_context import audit_actor, use_audit_actor
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.workspaces.models import WorkspaceRow


async def test_http_business_identity_and_audit_writes_match_current_physical_schema(site):
    """Create and modify a record through the real workspace endpoint.

    Then use a native ORM write to verify the primary key, creator, and actual updater.
    """
    client, database = site
    response = await setup(client)
    assert response.status_code == 201, response.text
    employee = response.json()["data"]["id"]
    assert str(UUID(employee)) == employee
    assert (await login(client)).status_code == 200
    response = await client.post(
        "/api/v1/workspaces", json={"key": "schema-http", "name": "Before"}
    )
    assert response.status_code == 201, response.text
    workspace = response.json()["data"]["id"]
    assert str(UUID(workspace)) == workspace
    response = await client.patch(f"/api/v1/workspaces/{workspace}", json={"name": "After"})
    assert response.status_code == 200, response.text
    alias = orm_alias(database.settings)

    def physical_row():
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "SELECT id,business_id,created_by,updated_by,created_at,updated_at "
                "FROM veriq_workspaces WHERE business_id=%s",
                (workspace,),
            )
            return cursor.fetchone()

    identity, business_id, creator, editor, created, updated = await run_orm_connection(
        alias, physical_row
    )
    assert type(identity) is int and identity >= 10000
    assert business_id == workspace and creator == editor == "USER:" + employee
    assert created <= updated
    rows = WorkspaceRow.objects.using(alias).filter(business_id=workspace)
    with use_audit_actor("SYSTEM:SCHEMA_HTTP_TEST"):
        assert await rows.aupdate(name="Native", updated_by=audit_actor()) == 1
    row = await rows.aget()
    assert row.business_id == workspace and row.pk == identity
    assert row.created_by == creator and row.created_at == created
    assert row.updated_by == "SYSTEM:SCHEMA_HTTP_TEST"
