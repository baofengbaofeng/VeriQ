"""Verify in a real database the commit boundary for confirming multiple drafts at once.

When creates and updates are mixed, any conflict must preserve all resource facts from before
confirmation.
"""

import pytest
from employee_fixture import login, setup, workspace
from test_publish import CATALOG, create
from agent_fixture import native_agent_action

from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.resources.models import ResourceDraftRow, ResourceRow
from srv.core.problem import Problem
from srv.agent.services.agent_resource_batch import _items


def _draft(key, rid=None):
    """Construct a complete draft expressible through the ordinary resource editor.

    An update points to the current revision, while a create carries only the resource identity and
    content to review.
    """
    result = {
        "type": "SAVE_RESOURCE_DRAFT",
        "resource": {"key": key, "name": key, "kind": "ELEMENT_CATALOG", "content": CATALOG},
    }
    if rid:
        result.update(resourceId=rid, revision=1)
    return result


def _prepare(confirmation, action, context=None):
    from srv.agent.services.agent_proposals_orm import resource_batch_proposal

    return resource_batch_proposal(
        confirmation.alias, confirmation.workspace, confirmation.employee, action, context
    )


async def test_stale_second_draft_rolls_back_first_and_its_audit(site):
    """The second draft is edited after review.

    Even if the confirmation transaction catches the conflict and continues committing, it must not
    retain the first create or its audit record.
    """
    client, db = site
    await setup(client)
    await login(client)
    workspace_id = await workspace(client)
    path = await create(client, workspace_id, "existing")
    rid = path.rsplit("/", 1)[1]
    uid = (await client.get("/api/v1/account")).json()["data"]["id"]
    call = await native_agent_action(client, db, workspace_id, uid, db.settings)
    group = {"type": "SAVE_RESOURCE_DRAFTS", "items": [_draft("new"), _draft("existing", rid)]}
    prepared = await call(_prepare, group, {"request": rid, "assets": []})
    assert prepared == group
    assert (await client.put(path + "/draft", json={"revision": 1, "content": CATALOG})).is_success
    alias = orm_alias(db.settings)
    audits = AuditRow.objects.using(alias)

    def read_audit_ids():
        return set(audits.values_list("business_id", flat=True))

    prior_audits = await run_orm_transaction(alias, read_audit_ids)

    def reject_second(confirmation):
        with pytest.raises(Problem) as stale:
            confirmation.draft_batch(prepared)
        assert stale.value.code == "STALE_REVISION"

    await call(reject_second)

    def verify_rollback():
        assert list(ResourceRow.objects.using(alias).values_list("key", flat=True)) == ["existing"]
        assert ResourceDraftRow.objects.using(alias).get(resource_id=rid).revision == 2
        assert read_audit_ids() == prior_audits

    await run_orm_transaction(alias, verify_rollback)


async def test_duplicate_keys_and_ids_block_batch_before_writes(site):
    """Two operations with duplicate resource identifiers or duplicate kind-and-key pairs make the review object.

    Ambiguous, so the whole group must be rejected and the database must produce no draft.
    """
    client, db = site
    await setup(client)
    await login(client)
    workspace_id = await workspace(client)
    uid = (await client.get("/api/v1/account")).json()["data"]["id"]
    call = await native_agent_action(client, db, workspace_id, uid, db.settings)
    for items in (
        [_draft("alpha"), _draft("alpha")],
        [_draft("one", uid), _draft("two", uid.upper())],
    ):
        with pytest.raises(Problem) as duplicate:
            await call(_prepare, {"type": "SAVE_RESOURCE_DRAFTS", "items": items})
        assert duplicate.value.code == "AGENT_RESOURCE_BATCH_DUPLICATE"
    alias = orm_alias(db.settings)
    assert not await run_orm_transaction(alias, lambda: ResourceRow.objects.using(alias).exists())


@pytest.mark.parametrize("count", [1, 6])
def test_group_size_rejected_before_database_access(count):
    """Enforce whole-group shape and count constraints before querying the database.

    A single item can still use the original confirmation flow, while more than five items must be
    split by the employee.
    """
    with pytest.raises(Problem) as invalid:
        _items(
            {
                "type": "SAVE_RESOURCE_DRAFTS",
                "items": [_draft(f"draft-{index}") for index in range(count)],
            }
        )
    assert invalid.value.code == "AGENT_RESOURCE_BATCH_INVALID"
