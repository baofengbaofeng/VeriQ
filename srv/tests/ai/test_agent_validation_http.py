"""Prepare resource validation from the real conversation endpoint.

Verify that human confirmation and receipt replay follow the shared form contract, workspace authorization,
and queue idempotency respectively.
"""

import json
from uuid import uuid4

from emulator import emulator
from test_agent_configuration import _completion_delta, _tool_delta
from employee_fixture import login, setup
from test_conversational_agent import conversation, submit
from test_publish import create
from employee_fixture import workspace

from srv.persistence.django_orm import orm_alias, run_orm_transaction


async def test_turn_validation_confirmation_replays_only_with_current_access(site):
    """Send resources and revisions from a normal conversation and queue only after a confirmation request.

    Repeated confirmation reuses the real job, and later revocation of edit permission rejects replaying the
    old receipt.
    """
    client, db = site
    await setup(client)
    await login(client)
    workspace_id = await workspace(client)
    uid = (await client.get("/api/v1/account")).json()["data"]["id"]
    resource = await create(client, workspace_id)
    rid = resource.rsplit("/", 1)[1]
    preview = (await client.get(resource + "/validation-preview")).json()["data"]
    async with emulator() as model:
        turns, _, _ = await conversation(client, workspace_id, model)
        model.output = {
            "reply": "Review this exact draft before queueing validation.",
            "proposal": {"type": "VALIDATE_RESOURCE", "resourceId": rid, "revision": 1},
        }
        turn = await submit(client, turns, f"Validate resource {rid} revision 1")
        assert turn["proposal"] == {**model.output["proposal"], "sourceHash": preview["sourceHash"]}
        from srv.execution.models import JobRow

        alias = orm_alias(db.settings)
        confirm = f"{turns}/{turn['id']}/confirm"
        unexpected_body = await client.post(confirm, json={})
        assert unexpected_body.status_code == 400
        assert unexpected_body.json()["code"] == "INVALID_REQUEST"
        assert not await run_orm_transaction(alias, lambda: JobRow.objects.using(alias).exists())
        first = await client.post(confirm)
        assert first.is_success, first.text
        receipt = first.json()["data"]["receipt"]
        assert receipt == {**turn["proposal"], "validationJobId": receipt["validationJobId"]}
        assert (await client.post(confirm)).json()["data"]["receipt"] == receipt
        await _assert_streamed_progress(client, turns, model, receipt)

        def revoke():
            from srv.workspaces.models import MemberRow

            assert list(JobRow.objects.using(alias).values_list("business_id", flat=True)) == [
                receipt["validationJobId"]
            ]
            assert (
                MemberRow.objects.using(alias)
                .filter(workspace_id=workspace_id, user_id=uid)
                .update(
                    role="VIEWER",
                )
                == 1
            )

        await run_orm_transaction(alias, revoke, lock_installation=True)
        denied = await client.post(confirm)
        assert denied.status_code == 403


async def _assert_streamed_progress(client, turns, model, receipt):
    """Trigger a real progress query through the local provider protocol.

    Check that the tool's returned content matches the compilation receipt the employee received and contains
    no business body text.
    """
    model.stream_responses[:] = [
        [
            _tool_delta(
                "get_validation_progress_v1",
                {"validationJobId": receipt["validationJobId"]},
                "read-validation",
            )
        ],
        [_completion_delta({"content": "Validation is queued."}, "stop")],
    ]
    streamed = await client.post(
        turns + "/stream",
        json={
            "requestId": str(uuid4()),
            "text": "Check progress of the validation we just queued.",
        },
    )
    assert streamed.is_success, streamed.text
    lines = streamed.text.splitlines()
    done = json.loads(lines[lines.index("event: done") + 1].removeprefix("data: "))
    assert [(step["name"], step["status"]) for step in done["steps"]] == [
        ("get_validation_progress_v1", "SUCCEEDED")
    ]
    messages = model.calls[-1]["body"]["messages"]
    progress = json.loads(
        next(message["content"] for message in messages if message["role"] == "tool")
    )
    assert progress == {key: value for key, value in receipt.items() if key != "type"} | {
        "state": "QUEUED"
    }
