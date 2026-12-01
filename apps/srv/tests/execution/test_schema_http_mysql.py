"""通过真实 HTTP 与 MySQL 证明业务 UUID、可信审计和 Core 写入在物理主键切换后继续成立。"""

from uuid import UUID

from sqlalchemy import text, update
from test_auth import login, setup

from veriq_server.audit_context import use_audit_actor
from veriq_server.db import Workspace


async def test_http_business_identity_and_audit_writes_survive_physical_key_switch(site):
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
    async with database.sessions() as session:
        row = (
            (
                await session.execute(
                    text(
                        "SELECT id,business_id,created_by,updated_by,created_at,updated_at "
                        "FROM veriq_workspaces WHERE business_id=:business"
                    ),
                    {"business": workspace},
                )
            )
            .mappings()
            .one()
        )
        assert type(row["id"]) is int and row["id"] > 0
        assert row["business_id"] == workspace
        assert row["created_by"] == row["updated_by"] == "USER:" + employee
        assert row["created_at"] <= row["updated_at"]
        creator, created = row["created_by"], row["created_at"]
    with use_audit_actor("SYSTEM:SCHEMA_HTTP_TEST"):
        async with database.sessions.begin() as session:
            await session.execute(
                update(Workspace).where(Workspace.id == workspace).values(name="Core")
            )
    async with database.sessions() as session:
        row = await session.get(Workspace, workspace)
        assert row is not None and row.id == workspace
        assert row.created_by == creator and row.created_at == created
        assert row.updated_by == "SYSTEM:SCHEMA_HTTP_TEST"
