"""Streaming conversation hands only complete draft groups to employee review.

One confirmation produces ordered real resource receipts, and later model history excludes the original
configuration.
"""

from copy import deepcopy
import json
from uuid import uuid4

from emulator import emulator
from test_agent_configuration import _completion_delta, _tool_delta
from employee_fixture import login, setup
from test_conversational_agent import conversation, submit
from test_publish import CATALOG
from employee_fixture import workspace

from srv.persistence.django_orm import orm_alias, run_orm_transaction


async def test_review_one_batch_then_replay_its_ordered_receipts(site):
    """After preparing two drafts the controlled provider receives only the item count.

    Employees can inspect the full content, and repeated confirmation cannot create resources or advance
    revisions again.
    """
    client, db = site
    await setup(client)
    await login(client)
    wid = await workspace(client)
    items = []
    for key in ("first", "second"):
        content = deepcopy(CATALOG)
        content["document"]["elements"][0]["locator"]["value"] = f"private-locator-{key}"
        items.append(
            {
                "type": "SAVE_RESOURCE_DRAFT",
                "resource": {
                    "kind": "ELEMENT_CATALOG",
                    "key": key,
                    "name": key,
                    "content": content,
                },
            }
        )
    group = {"type": "SAVE_RESOURCE_DRAFTS", "items": items}
    async with emulator() as model:
        turns, _, _ = await conversation(client, wid, model)
        model.stream_responses[:] = [
            [_tool_delta("prepare_resource_batch_v1", {"proposal": group}, "prepare-two-drafts")],
            [_completion_delta({"content": "Review these two draft changes together."}, "stop")],
        ]
        response = await client.post(
            turns + "/stream",
            json={
                "requestId": str(uuid4()),
                "text": "Prepare these two draft changes for one review.",
            },
        )
        assert response.is_success, response.text
        lines = response.text.splitlines()
        turn = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
        assert turn["proposal"] == group
        tool_reply = next(
            m["content"] for m in model.calls[-1]["body"]["messages"] if m["role"] == "tool"
        )
        assert json.loads(tool_reply) == {"type": "SAVE_RESOURCE_DRAFTS", "itemCount": 2}
        from srv.resources.models import ResourceRow

        alias = orm_alias(db.settings)
        assert not await run_orm_transaction(
            alias, lambda: ResourceRow.objects.using(alias).exists()
        )
        confirm = f"{turns}/{turn['id']}/confirm"
        first = await client.post(confirm)
        assert first.is_success, first.text
        receipt = first.json()["data"]["receipt"]
        assert receipt["type"] == "SAVE_RESOURCE_DRAFTS" and len(receipt["items"]) == 2
        assert (await client.post(confirm)).json()["data"]["receipt"] == receipt
        for source, saved in zip(items, receipt["items"], strict=True):
            assert (saved["type"], saved["revision"], saved["kind"]) == (
                "SAVE_RESOURCE_DRAFT",
                1,
                "ELEMENT_CATALOG",
            )
            path = f"/api/v1/workspaces/{wid}/resources/{saved['resourceId']}"
            assert (await client.get(path)).json()["data"]["key"] == source["resource"]["key"]
            assert (await client.get(path + "/draft")).json()["data"]["content"] == source[
                "resource"
            ]["content"]
        model.output = {"reply": "Both changes are saved."}
        await submit(client, turns, "Which draft changes have been saved?")
        assert "private-locator" not in json.dumps(model.calls[-1]["body"])
