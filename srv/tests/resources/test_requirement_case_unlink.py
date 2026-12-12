"""Exercise unlink authorization, revision ownership and audit rollback through real Web requests."""

from base64 import b64encode
from uuid import uuid4

from employee_fixture import client, login, new_member, setup, workspace
from test_publish import published

from srv.core.problem import Problem
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from srv.resources.services.requirement_parsing_worker import advance_requirement_parsing


async def test_unlink_uses_source_revision_and_fresh_link_identity(site, monkeypatch):
    c, db = site
    await setup(c)
    await login(c)
    ws, other = await workspace(c), await workspace(c, "other")
    await new_member(c, ws)
    base = f"/api/v1/workspaces/{ws}/requirement-documents"
    alias = orm_alias(db.settings)
    actor = (await c.get("/api/v1/account")).json()["data"]["id"]
    audits = AuditRow.objects.using(alias).filter(action="requirement.case_unlinked")
    revisions = []
    for _ in range(2):
        imported = await c.post(
            base,
            json={
                "requestId": str(uuid4()),
                "key": "refund",
                "file": {
                    "name": "policy.md",
                    "mediaType": "text/markdown",
                    "dataBase64": b64encode(b"Refunds are available within seven days.").decode(),
                },
            },
        )
        assert imported.status_code == 200, imported.text
        revisions.append(imported.json()["data"]["documentId"])
        assert await advance_requirement_parsing(db.settings)
        detail = (await c.get(f"{base}/{revisions[-1]}")).json()["data"]
        assert detail["parseStatus"] == "PARSED", detail
    first, second = revisions
    catalog = await published(
        c,
        db,
        ws,
        "refund_elements",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "refund", "locator": {"by": "veriqId", "value": "refund"}}],
        },
    )
    case = await published(
        c,
        db,
        ws,
        "refund_case",
        "CASE",
        {
            "schemaVersion": "1.0",
            "caseKey": "refund_case",
            "title": "Refund",
            "kind": "READ",
            "roleKey": "reader",
            "catalogVersionId": catalog,
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    )
    body = {"caseVersionId": case, "location": {"line": 1}}
    old_path = f"{base}/{first}/case-links"
    new_path = f"{base}/{second}/case-links"
    linked = (await c.post(old_path, json=body)).json()["data"]
    old_id = linked["id"]
    delete_path = f"{old_path}/{old_id}"

    async def ids(path):
        result = await c.get(path)
        assert result.status_code == 200, result.text
        return [row["id"] for row in result.json()["data"]["items"]]

    async def counts():
        return {
            row["documentId"]: row["linkedCaseCount"]
            for row in (await c.get(base)).json()["data"]["items"]
        }

    assert await ids(new_path) == [old_id]
    assert (await c.delete(f"{new_path}/{old_id}")).status_code == 404
    assert (
        await c.delete(
            f"/api/v1/workspaces/{other}/requirement-documents/{first}/case-links/{old_id}"
        )
    ).status_code == 404
    assert (await c.request("DELETE", delete_path, json={"linkId": old_id})).status_code == 400
    assert (await c.delete(delete_path, headers={"X-CSRF-Token": "invalid"})).status_code == 403
    async with client(c, "member@example.com") as viewer:
        assert (await viewer.delete(delete_path)).status_code == 403
    assert await counts() == {first: 1, second: 1}
    assert await ids(old_path) == [old_id]
    assert await audits.acount() == 0

    newer = (await c.post(new_path, json=body)).json()["data"]["id"]
    assert await ids(new_path) == [newer]

    def unavailable(*args, **kwargs):
        raise Problem(503, "AUDIT_UNAVAILABLE", "Audit unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(
            "srv.resources.services.requirement_case_links.record_domain_audit", unavailable
        )
        assert (await c.delete(f"{new_path}/{newer}")).status_code == 503
    assert await ids(new_path) == [newer]
    assert await audits.acount() == 0

    removed = await c.delete(f"{new_path}/{newer}")
    assert removed.status_code == 200 and removed.json()["data"] == {}
    assert await ids(old_path) == await ids(new_path) == [old_id]
    assert await counts() == {first: 1, second: 1}
    retained = (await c.post(new_path, json=body)).json()["data"]["id"]
    assert retained != newer
    assert (await c.delete(f"{new_path}/{newer}")).status_code == 404
    assert (await c.delete(delete_path)).status_code == 200
    assert await ids(old_path) == [] and await ids(new_path) == [retained]
    assert await counts() == {first: 0, second: 1}
    assert (await c.delete(delete_path)).status_code == 404
    assert (
        await audits.filter(workspace_id=ws, actor_id=actor, target_id__in=[newer, old_id]).acount()
        == 2
    )
    assert await audits.acount() == 2
