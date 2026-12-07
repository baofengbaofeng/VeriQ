"""Verify report history filters through the employee HTTP collection on isolated MySQL."""

from datetime import datetime, timedelta
from uuid import uuid4

from employee_fixture import client, login, new_member, setup, workspace
from srv.execution.models import RunRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.artifact_orm import store_native_artifact


async def test_run_history_filters_before_paging(site):
    """Combine alternatives, workspace scope, search and half-open creation bounds before paging."""
    web, db = site
    await setup(web)
    await login(web)
    owner = (await web.get("/api/v1/account")).json()["data"]["id"]
    chosen = await workspace(web)
    foreign = await workspace(web, "private")
    await new_member(web, chosen)
    alias = orm_alias(db.settings)
    start = datetime(2026, 1, 1)
    samples = [
        (chosen, "CONNECTED_LOCAL", "FINISHED", "PASSED", -1),
        (chosen, "CONNECTED_LOCAL", "FINISHED", "PASSED", 0),
        (chosen, "MANAGED_CLOUD", "FINISHED", "FAILED", 1),
        (chosen, "CONNECTED_LOCAL", "FINISHED", "ERROR", 2),
        (chosen, "OFFLINE_IMPORT", "FINISHED", "PASSED", 3),
        (chosen, "MANAGED_CLOUD", "RUNNING", None, 4),
        (chosen, "MANAGED_CLOUD", "QUEUED", None, 5),
        (chosen, "MANAGED_CLOUD", "FINISHED", "FAILED", 6),
        (foreign, "MANAGED_CLOUD", "FINISHED", "FAILED", 1),
    ]

    def seed():
        actor = f"USER:{owner}"
        ids = []
        for space, source, state, outcome, seconds in samples:
            run_id = str(uuid4())
            RunRow.objects.using(alias).create(
                business_id=run_id,
                workspace_id=space,
                initiator_user_id=owner,
                idempotency_key=run_id,
                request_hash="a" * 64,
                source=source,
                trigger_kind="MANUAL",
                state=state,
                snapshot_hash=store_native_artifact(alias, space, b"{}", actor),
                outcome_value=outcome or "",
                has_outcome=outcome is not None,
                created_at=start + timedelta(seconds=seconds),
                created_by=actor,
                updated_by=actor,
            )
            ids.append(run_id)
        return ids

    ids = await run_orm_transaction(alias, seed)
    url = f"/api/v1/workspaces/{chosen}/runs"
    filters = {
        "sources": "CONNECTED_LOCAL,MANAGED_CLOUD",
        "states": "FINISHED,RUNNING",
        "outcomes": "PASSED,FAILED",
        "from": "2026-01-01T08:00:00+08:00",
        "to": "2026-01-01T00:00:06Z",
    }
    async with client(web, "member@example.com") as member:

        async def matching(params):
            response = await member.get(url, params={"order": "CREATED_DESC", **params})
            assert response.status_code == 200, response.text
            page = response.json()["data"]
            return page["total"], [row["id"] for row in page["items"]]

        assert await matching({**filters, "page": 2, "size": 1}) == (2, [ids[1]])
        assert await matching({**filters, "q": "cloud"}) == (1, [ids[2]])
        assert await matching({**filters, "outcome": "PASSED"}) == (1, [ids[1]])
        assert await matching({"outcome": "ERROR"}) == (1, [ids[3]])
        assert await matching({"outcomes": "PENDING"}) == (2, [ids[6], ids[5]])
        assert await matching({**filters, "outcomes": "PENDING,PASSED"}) == (2, [ids[5], ids[1]])
        assert await matching({"states": "RUNNING,QUEUED"}) == (2, [ids[6], ids[5]])
        assert await matching({"to": "2026-01-01T00:00:00Z"}) == (1, [ids[0]])
        assert await matching({"from": filters["to"]}) == (1, [ids[7]])

        for params in (
            {"states": "RUNNING,unknown"},
            {"sources": ""},
            {"outcomes": "PASSED,"},
            {"outcome": "PENDING"},
            [("sources", "MANAGED_CLOUD"), ("sources", "CONNECTED_LOCAL")],
            {"from": "2026-01-01"},
            {"to": "bad"},
            {"from": filters["to"], "to": filters["from"]},
            {"from": filters["from"], "to": filters["from"]},
        ):
            rejected = await member.get(url, params=params)
            assert rejected.status_code == 400, rejected.text
            assert rejected.json()["code"] == "INVALID_FILTER"
        assert await matching({}) == (8, list(reversed(ids[:8])))
        denied = await member.get(f"/api/v1/workspaces/{foreign}/runs", params=filters)
        assert denied.status_code == 403
