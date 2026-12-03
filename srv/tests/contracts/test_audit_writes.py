"""Persist trusted creators and modifiers through production Django HTTP.

Roll back business changes when an audit write fails.
"""

from pathlib import Path
import runpy

from django.db import IntegrityError

from employee_fixture import client, login, new_member, setup, workspace
from srv.persistence.django_orm import orm_alias
from srv.workspaces.models import WorkspaceRow

site = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))["site"]


async def test_workspace_preserves_creation_actor_and_rolls_back_failed_update(
    site, monkeypatch
):
    """Use two real employee sessions to verify that creation audit data is not overwritten by later writes.

    Forged request headers have no effect, and original values survive a database transaction failure.
    """
    from srv.workspaces import workspace_drf

    browser, database = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    creator = (await browser.get("/api/v1/account")).json()["data"]["id"]
    identifier = await workspace(browser, "native_audit")
    editor = await new_member(browser, identifier, role="ADMIN")
    query = WorkspaceRow.objects.using(orm_alias(database.settings)).filter(
        business_id=identifier
    )
    created = await query.aget()
    assert (created.created_by, created.updated_by) == (
        f"USER:{creator}",
        f"USER:{creator}",
    )

    def reject_audit(*args, **kwargs):
        """Trigger the actual failure path inside the business update transaction.

        The site then rolls back the record on the same connection.
        """
        raise IntegrityError("Synthetic audit write failure")

    path = f"/api/v1/workspaces/{identifier}"
    async with client(browser, "member@example.com") as member:
        changed = await member.patch(
            path,
            json={"name": "Authorized edit"},
            headers={"X-Audit-Actor": "SYSTEM:FORGED"},
        )
        assert changed.status_code == 200
        with monkeypatch.context() as failure:
            failure.setattr(workspace_drf, "record_workspace_audit", reject_audit)
            rejected = await member.patch(path, json={"name": "Rejected edit"})
        assert rejected.status_code == 409

    persisted = await query.aget()
    assert persisted.name == "Authorized edit"
    assert persisted.created_at == created.created_at
    assert (persisted.created_by, persisted.updated_by) == (
        f"USER:{creator}",
        f"USER:{editor}",
    )
