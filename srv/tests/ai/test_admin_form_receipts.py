"""Use real employee form writes to verify conversation receipts and credential isolation.

Also check that provider revisions and workspace archival follow their transaction boundaries.
"""

from uuid import uuid4

from test_agent_sessions import _create, _scope
from test_generation import provider_config
from employee_fixture import new_member, workspace as create_workspace

from django.db import connections

from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.core.clock import now


async def test_admin_form_mutations_commit_only_scoped_receipts(site):
    """Fail a credential submission with the wrong capability, then reuse the same reference correctly.

    Check the authoritative receipts for versions, revisions, and archival.
    """
    client, database = site
    workspace = await _scope(client)
    conversation = await _create(client, workspace, "Administrative forms")
    cards = {
        capability: str(uuid4())
        for capability in (
            "AUTH_CREDENTIALS",
            "AI_PROVIDERS",
            "WORKSPACE_MEMBERS",
            "NOTIFICATION_INBOX",
            "WORKSPACE_ARCHIVE",
        )
    }
    alias = orm_alias(database.settings)

    def seed_forms():
        with connections[alias].cursor() as cursor:
            cursor.executemany(
                "INSERT INTO veriq_agent_turns "
                "(business_id,session_id,request_id,attempt_id,has_attempt_id,created_at,status,text,"
                "workspace_capability,has_workspace_capability) "
                "VALUES (%s,%s,%s,%s,1,%s,'COMPLETED','Open the administrative form',%s,1)",
                [
                    (turn, conversation["id"], str(uuid4()), str(uuid4()), now(), capability)
                    for capability, turn in cards.items()
                ],
            )

    await run_orm_transaction(alias, seed_forms, lock_installation=True)

    def origin(capability):
        return {"X-VeriQ-Agent-Form": cards[capability]}

    base = f"/api/v1/workspaces/{workspace}"
    secret = {
        "secretRef": "integration",
        "value": {"token": "synthetic"},
        "allowedIdentityIds": ["reader"],
    }
    failed = await client.post(base + "/credentials", json=secret, headers=origin("AI_PROVIDERS"))
    assert (failed.status_code, failed.json()["code"]) == (404, "AGENT_FORM_NOT_FOUND")
    assert (await client.get(base + "/credentials")).json()["data"]["items"] == []
    created = await client.post(
        base + "/credentials", json=secret, headers=origin("AUTH_CREDENTIALS")
    )
    assert created.status_code == 201, created.text
    version = created.json()["data"]["versionId"]
    address = base + f"/credentials/integration/versions/{version}/revoke"
    assert (
        await client.post(address, json={}, headers=origin("AUTH_CREDENTIALS"))
    ).status_code == 200

    replay = await client.post(address, json={}, headers=origin("AUTH_CREDENTIALS"))
    assert replay.status_code == 200
    providers = base + "/ai/providers"
    config = provider_config("https://api.openai.com/v1")
    provider = await client.post(providers, json=config, headers=origin("AI_PROVIDERS"))
    assert provider.status_code == 201, provider.text
    provider_id = provider.json()["data"]["id"]
    result = await client.put(
        providers + "/" + provider_id,
        json={**config, "monthlyBudgetUsd": 2},
        headers=origin("AI_PROVIDERS"),
    )
    assert result.status_code == 200, result.text
    assert (
        await client.delete(providers + "/" + provider_id, headers=origin("AI_PROVIDERS"))
    ).status_code == 200
    invitation = await client.post(
        base + "/invitations",
        json={"email": "receipt@example.test", "role": "VIEWER"},
        headers=origin("WORKSPACE_MEMBERS"),
    )
    assert invitation.status_code == 201, invitation.text
    invitation_id = invitation.json()["data"]["id"]
    member = await new_member(client, workspace)
    member_url = base + "/members/" + member
    for _ in range(2):
        response = await client.put(
            member_url,
            json={"role": "EXECUTOR", "status": "DISABLED"},
            headers=origin("WORKSPACE_MEMBERS"),
        )
        assert response.status_code == 200, response.text
    assert (await client.delete(member_url, headers=origin("WORKSPACE_MEMBERS"))).status_code == 200

    other = await create_workspace(client, "another")
    for identifier in [workspace, other]:
        invited = await client.post(
            f"/api/v1/workspaces/{identifier}/invitations",
            json={"email": "admin@example.com", "role": "VIEWER"},
        )
        assert invited.status_code == 201
    inbox = "/api/v1/notifications"
    notices = (await client.get(inbox)).json()["data"]["items"]
    by_space = {notice["workspaceId"]: notice["id"] for notice in notices}
    wrong = await client.post(
        inbox + "/" + by_space[other] + "/read", json={}, headers=origin("NOTIFICATION_INBOX")
    )
    assert wrong.status_code == 404
    for _ in range(2):
        marked = await client.post(
            inbox + "/" + by_space[workspace] + "/read",
            json={},
            headers=origin("NOTIFICATION_INBOX"),
        )
        assert marked.status_code == 200, marked.text
    assert (await client.delete(base, headers=origin("WORKSPACE_ARCHIVE"))).status_code == 200

    from srv.agent.models import FormReceiptRow

    receipts = await run_orm_transaction(
        alias,
        lambda: [
            (row.turn_id, row.action, row.target_id, row.revision if row.has_revision else None)
            for row in FormReceiptRow.objects.using(alias).filter(turn_id__in=cards.values())
        ],
    )
    assert len(receipts) == len(set(receipts))
    assert set(receipts) == {
        (cards["AUTH_CREDENTIALS"], "credential.version.created", version, None),
        (cards["AUTH_CREDENTIALS"], "credential.version.revoked", version, None),
        (cards["AI_PROVIDERS"], "ai.provider_configured", provider_id, 1),
        (cards["AI_PROVIDERS"], "ai.provider_configured", provider_id, 2),
        (cards["AI_PROVIDERS"], "ai.provider_deleted", provider_id, 3),
        (cards["WORKSPACE_MEMBERS"], "workspace.invited", invitation_id, None),
        (cards["WORKSPACE_MEMBERS"], "workspace.member_updated", member, None),
        (cards["WORKSPACE_MEMBERS"], "workspace.member_removed", member, None),
        (cards["NOTIFICATION_INBOX"], "notification.read", by_space[workspace], None),
        (cards["WORKSPACE_ARCHIVE"], "workspace.archived", workspace, None),
    }
