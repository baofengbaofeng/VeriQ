"""在真实数据库中检查一次确认多个草稿的提交边界，混合创建和更新时任何一项冲突都应保留确认前的全部资源事实。"""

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
    """构造通过普通资源编辑器可表达的完整草稿，更新指向当前修订，创建则仅携带待审阅的资源身份和内容。"""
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
    """第二个草稿在审阅后被编辑，确认事务即使捕获冲突并继续提交，也不能保留第一项创建或它的审计记录。"""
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
    """具有重复资源标识或重复类型与键的两项操作会让审阅对象含糊，因此应整组拒绝且数据库不产生草稿。"""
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
    """在查数据库之前先执行整组形状与数量约束，单项仍可走原先的确认流程，超出五项则须由员工拆分。"""
    with pytest.raises(Problem) as invalid:
        _items(
            {
                "type": "SAVE_RESOURCE_DRAFTS",
                "items": [_draft(f"draft-{index}") for index in range(count)],
            }
        )
    assert invalid.value.code == "AGENT_RESOURCE_BATCH_INVALID"
