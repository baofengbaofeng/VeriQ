"""Submit requests to the real generation endpoint through the provider emulator.

Check context, budget reservation, and resources and billing after manual review.
"""

import asyncio
import json
from copy import deepcopy
from datetime import timedelta
from uuid import uuid4

import httpx
import pytest
import test_employee_oauth_http
from emulator import CASE, emulator
from employee_fixture import login, setup
from test_publish import create, publish
from employee_fixture import client, new_member, workspace

from control_fixture import bind_loopback_sockets, listen_control
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.config.settings import Settings
from srv.operations.models import AuditRow

oauth_fixture = test_employee_oauth_http.oauth_fixture


async def test_provider_list_is_scoped_and_empty_without_keys(site):
    """Query the new workspace's provider list after installation and administrator login.

    Check the empty collection structure returned without a configured key.
    """
    c, _ = site
    assert (await setup(c)).status_code == 201
    assert (await login(c)).status_code == 200
    ws = await workspace(c)
    response = await c.get(f"/api/v1/workspaces/{ws}/ai/providers")
    assert response.status_code == 200, response.text
    assert response.json()["data"]["items"] == []


async def test_provider_key_is_write_only_and_generation_disabled(site):
    """Create a disabled provider with a saved key.

    Verify the response exposes only configuration state and generation requests return a provider-disabled
    error.
    """

    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}/ai"
    config = {
        "name": "Example",
        "adapter": "OPENAI_COMPATIBLE",
        "baseURL": "https://api.openai.com/v1",
        "model": "explicit-user-model",
        "apiKey": "synthetic-provider-key",
        "enabled": False,
        "monthlyBudgetUsd": 1,
        "inputUsdPerMillion": 1,
        "outputUsdPerMillion": 2,
        "maxOutputTokens": 128000,
        "maxRequestUsd": 1,
    }
    for field in ("name", "model", "apiKey"):
        invalid = await c.post(base + "/providers", json={**config, field: " \t\u3000 "})
        assert invalid.status_code == 400, invalid.text
        assert invalid.json()["code"] == "INVALID_REQUEST"
    response = await c.post(base + "/providers", json=config)
    assert response.status_code == 201, response.text
    provider = response.json()["data"]
    assert provider["keyConfigured"] is True
    assert provider["maxOutputTokens"] == 128000
    assert "synthetic-provider-key" not in response.text
    path = base + "/providers/" + provider["id"]
    details = await c.get(path)
    assert details.status_code == 200 and details.json()["data"] == provider
    listing = await c.get(
        base + "/providers",
        params={"adapter": "OPENAI_COMPATIBLE", "enabled": "false", "q": "EXAMP"},
    )
    assert listing.status_code == 200 and listing.json()["data"]["items"] == [provider]
    update = dict(config, name="Renamed Provider")
    del update["apiKey"]
    over_limit = await c.put(path, json={**update, "maxOutputTokens": 128001})
    assert over_limit.status_code == 400, over_limit.text
    assert (await c.get(path)).json()["data"] == provider
    renamed = await c.put(path, json=update)
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["data"]["revision"] == 2
    assert renamed.json()["data"]["keyConfigured"] is True

    response = await c.post(
        base + "/generations",
        json={
            "requestId": str(uuid4()),
            "providerId": provider["id"],
            "purpose": "BOUNDARY_SUGGESTION",
            "prompt": "Suggest login boundaries",
        },
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "AI_PROVIDER_DISABLED"
    assert (await c.delete(path)).status_code == 200
    assert (await c.get(path)).status_code == 404


def provider_config(endpoint, **changes):
    """Generate a provider configuration pointing at the test model endpoint.

    Rates, budget, and output limits can be overridden per test to fix expected billing.
    """
    return {
        "name": "Local protocol emulator",
        "adapter": "OPENAI_COMPATIBLE",
        "baseURL": endpoint,
        "model": "emulator",
        "apiKey": "synthetic-provider-key",
        "enabled": True,
        "monthlyBudgetUsd": 1,
        "inputUsdPerMillion": 1,
        "outputUsdPerMillion": 2,
        "maxOutputTokens": 1024,
        "maxRequestUsd": 1,
        **changes,
    }


async def ai_setup(c, endpoint, **changes):
    """Create a workspace and provider with a real administrator session.

    Return the scoped identifier, endpoint prefix, and the publicly persisted configuration.
    """
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}/ai"
    r = await c.post(base + "/providers", json=provider_config(endpoint, **changes))
    assert r.status_code == 201, r.text
    return ws, base, r.json()["data"]


def request(pid, **changes):
    """Allocate a new request identifier for each independent generation.

    Replay of the same request reuses the original dictionary by the caller to preserve idempotency
    conditions.
    """
    return {
        "requestId": str(uuid4()),
        "providerId": pid,
        "purpose": "BOUNDARY_SUGGESTION",
        "prompt": "Boundary suggestions based on REQ-1: login accepts valid passwords.",
        **changes,
    }


async def assert_generation_history(c, base, generation):
    """Verify history preserves the generation result and attributes it to the signed-in employee."""
    actor = (await c.get("/api/v1/account")).json()["data"]
    history = await c.get(base + "/generations/" + generation["id"])
    assert history.status_code == 200, history.text
    assert history.json()["data"] == {
        **generation,
        "actorId": actor["id"],
        "actorName": actor["displayName"],
    }


async def test_generation_rejects_blank_prompt_before_model_call(site):
    """Reject blank prompts in preview and generation before any model request or reservation."""
    c, _ = site
    async with emulator() as model:
        _, base, provider = await ai_setup(c, model.base_url)
        for path in ("/context", "/generations"):
            response = await c.post(
                base + path, json=request(provider["id"], prompt=" \t\u3000\ufeff ")
            )
            assert response.status_code == 400, response.text
            assert response.json()["code"] == "INVALID_REQUEST"
        assert not model.calls
        assert (await c.get(base + "/generations")).json()["data"]["items"] == []


@pytest.mark.parametrize("adapter", ["OPENAI_COMPATIBLE", "ANTHROPIC"])
async def test_sdk_real_http_usage_context_and_idempotency(site, adapter):
    """Submit generation requests with sensitive fields through both provider protocols.

    Check redaction, settlement by actual usage, and call counts for repeated requests.
    """

    c, db = site
    async with emulator() as model:
        model.output = {"suggestions": ["Empty password is rejected"], "basis": "REQ-1"}
        model.output_tokens = 10000
        _, base, p = await ai_setup(c, model.base_url, adapter=adapter, maxOutputTokens=128000)
        req = request(p["id"], data={"password": "do-not-send", "safe": 42})
        preview = await c.post(base + "/context", json=req)
        assert preview.status_code == 200, preview.text
        assert not model.calls
        ctx = preview.json()["data"]
        assert ctx["context"]["data"]["password"] == "[REDACTED]"
        req["contextHash"] = ctx["contextHash"]
        result = await c.post(base + "/generations", json=req)
        assert result.status_code == 201, result.text
        g = result.json()["data"]
        assert g["status"] == "SUCCEEDED", g
        assert (g["inputTokens"], g["outputTokens"]) == (80, 10000)
        assert g["costUsd"] == 0.02008 and g["costState"] == "ESTIMATED"
        assert g["output"] == model.output
        assert len(model.calls) == 1
        assert model.calls[0]["body"]["max_tokens"] == 128000
        assert "do-not-send" not in str(model.calls[0]["body"])
        again = await c.post(base + "/generations", json=req)
        assert again.json()["data"]["id"] == g["id"]
        assert len(model.calls) == 1
        conflict = await c.post(base + "/generations", json={**req, "prompt": "changed"})
        assert conflict.status_code == 409
        assert len(model.calls) == 1
        denied = await c.post(
            base + "/generations/" + g["id"] + "/review", json={"decision": "ACCEPT_DRAFT"}
        )
        assert denied.status_code == 422
        assert (
            await c.post(base + "/generations/" + g["id"] + "/review", json={"decision": "REJECT"})
        ).json()["data"]["status"] == "REJECTED"

        from srv.ai.models import AiProviderRow

        alias = orm_alias(db.settings)
        ciphertext = await run_orm_transaction(
            alias, lambda: AiProviderRow.objects.using(alias).get(business_id=p["id"]).ciphertext
        )
        assert b"synthetic-provider-key" not in ciphertext

        connection_route = base + f"/providers/{p['id']}/connection-tests"
        connection_request = {"requestId": str(uuid4())}
        connected = await c.post(connection_route, json=connection_request)
        assert connected.status_code == 200, connected.text
        connection = connected.json()["data"]
        assert (connection["purpose"], connection["status"]) == ("CONNECTION_TEST", "SUCCEEDED")
        repeated = await c.post(connection_route, json=connection_request)
        assert repeated.json()["data"]["id"] == connection["id"]
        assert len(model.calls) == 2


async def test_canonical_case_review_writes_only_draft(site):
    """Generate a case from a published catalog version.

    Check that the resource list is empty before manual acceptance and has no published version even after
    acceptance.
    """

    c, db = site
    async with emulator() as model:
        ws, base, p = await ai_setup(c, model.base_url)
        catalog_path = await create(c, ws)
        # Publish an immutable catalog with a test-only validation receipt to give the generation request a
        # fixed version, then confirm review acceptance produces only an unpublished draft.

        version, _, _ = await publish(c, db, catalog_path)
        model.output = deepcopy(CASE)
        model.output["document"]["catalogVersionId"] = version["id"]
        req = request(p["id"], purpose="CASE_DRAFT", versionIds=[version["id"]])
        result = await c.post(base + "/generations", json=req)
        assert result.status_code == 201, result.text
        g = result.json()["data"]
        assert g["status"] == "SUCCEEDED", g
        resources = await c.get(f"/api/v1/workspaces/{ws}/resources?kind=CASE")
        assert resources.json()["data"]["items"] == []
        accepted = await c.post(
            base + "/generations/" + g["id"] + "/review",
            json={"decision": "ACCEPT_DRAFT", "key": "generated", "name": "Generated"},
        )
        assert accepted.status_code == 200, accepted.text
        generation = accepted.json()["data"]
        assert generation["resourceState"] == "DRAFT"
        resource = await c.get(f"/api/v1/workspaces/{ws}/resources/{generation['resourceId']}")
        assert resource.json()["data"]["status"] == "DRAFT"
        assert "latestVersionId" not in resource.json()["data"]
        assert len(model.calls) == 1


async def test_concurrent_budget_cancel_unknown_cost_and_revocation(site):
    """Block the first real model request, then contend for the same budget.

    Check unknown-cost reservations on cancellation and replay results after the provider is disabled.
    """

    c, _ = site
    async with emulator() as model:
        model.output = {"suggestions": [], "basis": "REQ-1"}
        _, base, p = await ai_setup(c, model.base_url, monthlyBudgetUsd=0.012)
        req = request(p["id"])
        preview = await c.post(base + "/context", json=req)
        reserve = preview.json()["data"]["reservedUsd"]
        assert reserve > 0.006
        model.wait = True
        model.release.clear()
        first = asyncio.create_task(c.post(base + "/generations", json=req))
        await asyncio.wait_for(model.started.wait(), 5)
        rejected = await c.post(base + "/generations", json=request(p["id"]))
        assert rejected.status_code == 429, rejected.text
        history = (await c.get(base + "/generations")).json()["data"]["items"]
        assert len(history) == 1 and history[0]["costState"] == "UNKNOWN"
        cancel_path = base + "/generations/" + history[0]["id"] + "/cancel"
        unexpected_body = await c.post(cancel_path, json={})
        assert unexpected_body.status_code == 400
        assert (await c.get(base + "/generations/" + history[0]["id"])).json()["data"][
            "status"
        ] == "RUNNING"
        cancelled = await c.post(cancel_path)
        assert cancelled.json()["data"]["status"] == "CANCELLED"
        budget = (await c.get(base + "/providers/" + p["id"])).json()["data"]["budget"]
        assert budget["heldUsd"] == reserve
        model.usage = False
        model.release.set()
        done = await first
        assert done.json()["data"]["status"] == "CANCELLED"
        assert "costUsd" not in done.json()["data"]
        assert len(model.calls) == 1
        update = provider_config(model.base_url, enabled=False)
        update.pop("apiKey")
        assert (await c.put(base + "/providers/" + p["id"], json=update)).status_code == 200
        denied = await c.post(base + "/generations", json=req)
        assert denied.status_code == 409


async def test_roles_scopes_endpoint_and_output_redaction(site):
    """Make requests as a read-only member, from another workspace, and to an unauthorized endpoint.

    Check that neither model output nor error messages can echo the key.
    """
    c, _ = site
    async with emulator() as model:
        ws, base, p = await ai_setup(c, model.base_url)
        await new_member(c, ws, role="VIEWER")
        async with client(c, "member@example.com") as viewer:
            assert (await viewer.get(base + "/providers")).status_code == 200
            assert (
                await viewer.post(base + "/generations", json=request(p["id"]))
            ).status_code == 403
            assert (
                await viewer.post(base + "/providers", json=provider_config(model.base_url))
            ).status_code == 403
        other = await workspace(c, "other")
        response = await c.post(f"/api/v1/workspaces/{other}/ai/generations", json=request(p["id"]))
        assert response.status_code == 404
        for endpoint in [
            "https://example.com/v1",
            "http://169.254.169.254/v1",
            model.base_url + "/escape",
            model.base_url + "?redirect=x",
        ]:
            assert (
                await c.post(base + "/providers", json=provider_config(endpoint))
            ).status_code == 422
        model.output = {"suggestions": ["synthetic-provider-key"], "basis": "REQ-1"}
        result = await c.post(base + "/generations", json=request(p["id"]))
        assert result.json()["data"]["output"]["suggestions"] == ["[REDACTED]"]
        model.status = 500
        error = await c.post(base + "/generations", json=request(p["id"]))
        assert error.json()["data"]["status"] == "FAILED"
        assert error.json()["data"]["costState"] == "UNKNOWN"
        assert "secret-must-never-leak" not in error.text
        # A failed request adds only one model call; assert the total stays at two, confirming SDK
        # automatic retries are disabled and no extra budget is consumed after failure.
        assert len(model.calls) == 2


async def test_invalid_output_unknown_usage_and_context_revision_guards(site):
    """Return responses with invalid fields and missing usage, then submit a low budget and a stale context.

    Verify rejection happens before an extra model call.
    """
    c, _ = site
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url)
        model.output = {
            "synthetic-provider-key": "unsafe dynamic member",
            "suggestions": [],
            "basis": "REQ",
        }
        result = await c.post(base + "/generations", json=request(p["id"]))
        g = result.json()["data"]
        assert g["status"] == "FAILED" and g["errorCode"] == "AI_OUTPUT_INVALID"
        assert "synthetic-provider-key" not in result.text
        assert "output" not in g
        model.output = {"suggestions": [], "basis": "REQ"}
        model.usage = False
        result = await c.post(base + "/generations", json=request(p["id"]))
        assert result.json()["data"]["costState"] == "UNKNOWN"
        assert "costUsd" not in result.json()["data"]
        lower = provider_config(model.base_url, monthlyBudgetUsd=0)
        lower.pop("apiKey")
        assert (await c.put(base + "/providers/" + p["id"], json=lower)).status_code == 409
        mismatch = request(p["id"], contextHash="0" * 64)
        assert (await c.post(base + "/generations", json=mismatch)).status_code == 409
        assert len(model.calls) == 2


@pytest.mark.parametrize("mode", ["logout", "unknown", "cancel", "oauth", "connection"])
async def test_generation_settles_after_authorization_loss(oauth_deployment, site, mode):
    """End delivery while a real HTTP call is outstanding, then inspect its original reservation."""
    c, db = site
    async with emulator() as model:
        ws, base, provider = await ai_setup(c, model.base_url)
        provider_path = base + "/providers/" + provider["id"]
        path = base + "/generations"
        body = request(provider["id"])
        submit = path
        if mode == "connection":
            submit = provider_path + "/connection-tests"
            body = {"requestId": str(uuid4())}
        headers = {}
        if mode == "oauth":
            employee = (await c.get("/api/v1/account")).json()["data"]["id"]
            oauth_deployment.configuration.subjects["employee"] = employee
            token = oauth_deployment.issue()
            headers["Authorization"] = "Bearer " + token
        model.output = {"suggestions": ["withheld result"], "basis": "REQ"}
        model.usage = mode != "unknown"
        model.wait = True
        model.release.clear()
        pending = asyncio.create_task(c.post(submit, json=body, headers=headers))
        try:
            await asyncio.wait_for(model.started.wait(), 10)
            booked = (await c.get(path)).json()["data"]["items"][0]
            if mode == "cancel":
                assert (await c.post(path + "/" + booked["id"] + "/cancel")).is_success
            if mode == "oauth":
                oauth_deployment.inactive.add(token)
            else:
                assert (await c.post("/api/v1/auth/logout", json={})).is_success
        finally:
            model.release.set()
            result = await pending
        assert result.status_code == 401 and "withheld result" not in result.text
        if mode != "oauth":
            assert (await login(c)).is_success
        item = (await c.get(path)).json()["data"]["items"][0]
        assert item["status"] == ("CANCELLED" if mode == "cancel" else "FAILED")
        assert item["errorCode"] == (
            "AI_CANCELLED_UPSTREAM_UNKNOWN" if mode == "cancel" else "AI_OUTPUT_WITHHELD"
        )
        assert "output" not in item
        replay = await c.post(submit, json=body)
        assert replay.json()["data"] == {
            key: value for key, value in item.items() if key not in {"actorName", "actorId"}
        }
        assert len(model.calls) == 1
        budget = (await c.get(provider_path)).json()["data"]["budget"]
        if mode == "unknown":
            assert item["costState"] == "UNKNOWN" and "costUsd" not in item
            assert budget["heldUsd"] == booked["reservedUsd"]
        else:
            assert (item["inputTokens"], item["outputTokens"]) == (80, 40)
            assert item["costUsd"] == 0.00016 and budget["heldUsd"] == 0
        audit = AuditRow.objects.using(orm_alias(db.settings)).filter(
            workspace_id=ws, target_id=booked["id"]
        )
        assert await audit.filter(action="ai.request_finished").acount() == int(mode != "cancel")
        assert await audit.filter(action="ai.usage_settled").acount() == int(mode == "cancel")
        config = provider_config(model.base_url, model="changed")
        assert (await c.put(provider_path, json=config)).status_code == 200


async def test_generation_loses_workspace_edit_on_second_node(site):
    """A second ASGI instance changes the member role before the first instance receives usage."""
    c, db = site
    async with emulator() as model:
        ws, base, provider = await ai_setup(c, model.base_url)
        member = await new_member(c, ws, role="EDITOR")
        sockets = bind_loopback_sockets()
        other = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
        path = base + "/generations"
        model.output = {"suggestions": ["withheld result"], "basis": "REQ"}
        model.wait = True
        model.release.clear()
        async with (
            listen_control(db.settings, db, sockets),
            client(c, "member@example.com") as editor,
        ):
            pending = asyncio.create_task(editor.post(path, json=request(provider["id"])))
            try:
                await asyncio.wait_for(model.started.wait(), 10)
                changed = await c.put(
                    f"{other}/api/v1/workspaces/{ws}/members/{member}",
                    json={"role": "VIEWER", "status": "ACTIVE"},
                )
                assert changed.status_code == 200
            finally:
                model.release.set()
                result = await pending
            assert result.status_code == 403 and "withheld result" not in result.text
            item = (await c.get(other + path)).json()["data"]["items"][0]
            assert item["status"] == "FAILED" and item["errorCode"] == "AI_OUTPUT_WITHHELD"
            assert item["costUsd"] == 0.00016 and "output" not in item
            assert item["actorId"] == member and len(model.calls) == 1


async def test_revocation_during_http_settles_usage_and_withholds_output(site):
    """Disable the provider after the model has received the request but before it responds.

    History must withhold output and still account for the measured usage.
    """
    c, _ = site
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url)
        model.output = {"suggestions": ["private result"], "basis": "REQ"}
        model.wait = True
        model.release.clear()
        pending = asyncio.create_task(c.post(base + "/generations", json=request(p["id"])))
        await asyncio.wait_for(model.started.wait(), 5)
        config = provider_config(model.base_url, enabled=False)
        config.pop("apiKey")
        disabled = await c.put(base + "/providers/" + p["id"], json=config)
        assert disabled.status_code == 200, disabled.text
        model.release.set()
        result = await pending
        assert result.status_code == 409
        history = (await c.get(base + "/generations")).json()["data"]["items"]
        assert history[0]["status"] == "FAILED" and "output" not in history[0]
        assert history[0]["costUsd"] == 0.00016
        assert history[0]["errorCode"] == "AI_OUTPUT_WITHHELD"
        assert len(model.calls) == 1


async def test_zero_budget_even_with_zero_price_blocks_http(site):
    """Set both model rates and the monthly budget to zero.

    Confirm the request ends with a budget overrun before reaching the provider endpoint.
    """
    c, _ = site
    async with emulator() as model:
        _, base, p = await ai_setup(
            c, model.base_url, monthlyBudgetUsd=0, inputUsdPerMillion=0, outputUsdPerMillion=0
        )
        response = await c.post(base + "/generations", json=request(p["id"]))
        assert response.status_code == 429, response.text
        assert not model.calls


async def test_provider_delete_matches_contract_and_history_is_withheld(site):
    """Generate a usable suggestion first, then delete the provider.

    Check the delete response structure, list changes, and masking of results in existing generation records.
    """

    c, _ = site
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url)
        model.output = {"suggestions": [], "basis": "REQ"}
        generated = await c.post(base + "/generations", json=request(p["id"]))
        assert generated.status_code == 201
        data = generated.json()["data"]
        path = base + "/generations/" + data["id"]
        detail = await c.get(path)
        actor = (await c.get("/api/v1/account")).json()["data"]
        assert detail.status_code == 200
        assert detail.json()["data"] == {
            **data,
            "actorId": actor["id"],
            "actorName": actor["displayName"],
        }
        provider_path = base + "/providers/" + p["id"]
        assert (await c.request("DELETE", provider_path, json={})).status_code == 400
        assert (await c.get(provider_path)).status_code == 200
        deleted = await c.delete(provider_path)
        assert deleted.status_code == 200, deleted.text
        assert deleted.json()["data"] == {}
        assert (await c.get(base + "/providers")).json()["data"]["items"] == []
        history = (await c.get(base + "/generations", params={"q": "suggestion"})).json()["data"][
            "items"
        ]
        assert "output" not in history[0]
        assert history[0]["errorCode"] == "AI_OUTPUT_WITHHELD"
        assert (await c.get(path)).json()["data"] == history[0]


async def test_candidate_changed_during_model_http_rejects_stale_output(site):
    """Modify the target draft revision through the endpoint while the model waits.

    Confirm the stale-context result is recorded as a failure and its output unreadable.
    """
    c, db = site
    async with emulator() as model:
        ws, base, p = await ai_setup(c, model.base_url)

        catalog_path = await create(c, ws)
        version, _, _ = await publish(c, db, catalog_path)
        model.output = deepcopy(CASE)
        model.output["document"]["catalogVersionId"] = version["id"]
        candidate = await create(c, ws, "target", model.output)
        model.wait = True
        model.release.clear()
        pending = asyncio.create_task(
            c.post(
                base + "/generations",
                json=request(p["id"], purpose="CASE_DRAFT", resourceId=candidate.split("/")[-1]),
            )
        )
        await asyncio.wait_for(model.started.wait(), 5)
        content = deepcopy(model.output)
        content["document"]["title"] = "User changed the candidate"
        updated = await c.put(candidate + "/draft", json={"revision": 1, "content": content})
        assert updated.status_code == 200, updated.text
        model.release.set()
        result = await pending
        assert result.status_code == 201, result.text
        assert result.json()["data"]["status"] == "FAILED"
        assert result.json()["data"]["errorCode"] == "AI_CONTEXT_CHANGED"
        assert "output" not in result.json()["data"]


async def test_invalid_model_json_retains_known_usage_and_cost(site):
    """Have the model body contain unparseable content and a test key.

    Check the failure record still bills the reported usage and hides the raw body.
    """
    c, _ = site
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url)
        model.raw_content = "invalid JSON containing synthetic-provider-key"
        response = await c.post(base + "/generations", json=request(p["id"]))
        assert response.status_code == 201, response.text
        g = response.json()["data"]
        assert g["status"] == "FAILED"
        assert g["costState"] == "ESTIMATED" and g["costUsd"] == 0.00016
        assert (g["inputTokens"], g["outputTokens"]) == (80, 40)
        assert "synthetic-provider-key" not in response.text


async def test_operator_endpoint_revocation_withholds_output_and_allows_config_repair(site):
    """Restart the application with a configuration that removed the original endpoint.

    Check historical suggestions are hidden while the provider configuration can still be changed to an
    allowed address.
    """
    c, db = site
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url)
        model.output = {"suggestions": ["prior advice"], "basis": "REQ"}
        assert (await c.post(base + "/generations", json=request(p["id"]))).status_code == 201
        settings = Settings(
            database_url=db.settings.database_url,
            public_url=str(c.base_url).rstrip("/"),
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
        )
        test_sockets = bind_loopback_sockets(0, "127.0.0.1")
        test_origin = f"http://127.0.0.1:{test_sockets[0].getsockname()[1]}"
        async with listen_control(settings, db, test_sockets):
            async with httpx.AsyncClient(
                base_url=test_origin, cookies=c.cookies, headers=dict(c.headers), trust_env=False
            ) as restarted:
                history = (await restarted.get(base + "/generations")).json()["data"]["items"]
                assert "output" not in history[0]
                assert history[0]["errorCode"] == "AI_OUTPUT_WITHHELD"
                repaired = provider_config("https://api.openai.com/v1", enabled=False)
                repaired.pop("apiKey")
                updated = await restarted.put(base + "/providers/" + p["id"], json=repaired)
                assert updated.status_code == 200, updated.text
                assert len(model.calls) == 1


async def test_nonfinite_prices_are_rejected_as_invalid_json_without_provider_row(site):
    """Submit a raw request body with a non-finite budget value.

    Confirm the service rejects it before creating an extra provider row or calling the model.
    """
    c, _ = site
    async with emulator() as model:
        _, base, _ = await ai_setup(c, model.base_url)
        invalid = provider_config(model.base_url, monthlyBudgetUsd=float("nan"))
        response = await c.post(
            base + "/providers",
            content=json.dumps(invalid),
            headers={"Content-Type": "application/json"},
        )
        assert response.status_code == 400, response.text
        assert response.json()["code"] == "INVALID_REQUEST"
        assert len((await c.get(base + "/providers")).json()["data"]["items"]) == 1
        assert not model.calls


@pytest.mark.parametrize("unusable", ["nested_case", "surrogate_advice", "surrogate_key"])
async def test_fix1_unusable_output_finalizes_known_usage_without_draft(site, unusable):
    """Return candidate results that are too deep or contain illegal code points.

    Check that both failure state and actual usage are persisted and no visible case draft appears.
    """
    c, db = site
    async with emulator() as model:
        ws, base, p = await ai_setup(c, model.base_url)
        purpose = "BOUNDARY_SUGGESTION"
        if unusable == "nested_case":
            purpose = "CASE_DRAFT"
            nested = 0
            for _ in range(200):
                nested = [nested]
            model.output = deepcopy(CASE)
            model.output["document"]["steps"][0]["afterAssertions"] = [
                {
                    "id": "nested",
                    "type": "responseField",
                    "source": "response:read",
                    "pointer": "/ok",
                    "operator": "equals",
                    "expected": nested,
                    "severity": "BLOCK",
                    "expectedSource": "REQ-1",
                }
            ]
        elif unusable == "surrogate_advice":
            model.output = {"suggestions": [], "basis": "\ud800"}
        else:
            model.output = {"suggestions": [], "basis": "REQ-1", "\ud800": "unsafe"}
        response = await c.post(base + "/generations", json=request(p["id"], purpose=purpose))
        assert response.status_code == 201, response.text
        g = response.json()["data"]
        assert g["status"] == "FAILED", g
        assert g["costState"] == "ESTIMATED" and g["costUsd"] == 0.00016
        assert (g["inputTokens"], g["outputTokens"]) == (80, 40)
        assert g["errorCode"] == "AI_OUTPUT_INVALID"
        assert g["diagnostics"][0]["code"] == (
            "AI_OUTPUT_NESTING_LIMIT" if unusable == "nested_case" else "AI_OUTPUT_NOT_PORTABLE"
        )
        assert "output" not in g
        await assert_generation_history(c, base, g)
        assert (await c.get(f"/api/v1/workspaces/{ws}/resources?kind=CASE")).json()["data"][
            "items"
        ] == []
        budget = (await c.get(base + "/providers/" + p["id"])).json()["data"]["budget"]
        assert budget["heldUsd"] == 0 and budget["estimatedUsedUsd"] == 0.00016

        from srv.ai.models import AiGenerationRow

        alias = orm_alias(db.settings)
        persisted = await run_orm_transaction(
            alias, lambda: AiGenerationRow.objects.using(alias).get(business_id=g["id"])
        )
        assert (
            persisted.status == "FAILED"
            and persisted.has_cost_micros
            and persisted.cost_micros == 160
        )
        assert len(model.calls) == 1


@pytest.mark.parametrize("adapter", ["OPENAI_COMPATIBLE", "ANTHROPIC"])
async def test_fix1_truncated_sdk_reply_retains_verified_usage(site, adapter):
    """Have both model protocols report reaching the output limit.

    Check that truncated text is discarded and known usage releases the reservation and is billed.
    """
    c, _ = site
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url, adapter=adapter, maxOutputTokens=32)
        model.raw_content = '{"unfinished":'
        model.finish_reason = "length"
        model.stop_reason = "max_tokens"
        model.output_tokens = 32
        response = await c.post(base + "/generations", json=request(p["id"]))
        assert response.status_code == 201, response.text
        g = response.json()["data"]
        assert g["status"] == "FAILED" and g["errorCode"] == "AI_INCOMPLETE_OUTPUT"
        assert g["costState"] == "ESTIMATED" and g["costUsd"] == 0.000144
        assert (g["inputTokens"], g["outputTokens"]) == (80, 32)
        assert "output" not in g
        budget = (await c.get(base + "/providers/" + p["id"])).json()["data"]["budget"]
        assert budget["heldUsd"] == 0 and budget["estimatedUsedUsd"] == 0.000144
        await assert_generation_history(c, base, g)
        assert len(model.calls) == 1


@pytest.mark.parametrize("raw", ["\ud800", None], ids=["raw_unicode", "parser_nesting"])
async def test_fix1_parser_failure_finalizes_known_usage(site, raw):
    """Trigger parsing failures with an illegal code point and an over-deep array.

    Compare final usage in the immediate response, history, and provider billing.
    """
    c, _ = site
    if raw is None:
        # Nest the array deep enough to trigger the Python 3.12 JSON decoder recursion error, while keeping
        # the payload under 128 KiB.
        depth = 10000
        raw = "[" * depth + "0" + "]" * depth
        assert len(raw.encode()) < 128 * 1024
        with pytest.raises(RecursionError):
            json.loads(raw)
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url)
        model.raw_content = raw
        response = await c.post(base + "/generations", json=request(p["id"]))
        assert response.status_code == 201, response.text
        g = response.json()["data"]
        assert g["status"] == "FAILED" and g["errorCode"] == "AI_INVALID_JSON"
        assert g["costState"] == "ESTIMATED" and g["costUsd"] == 0.00016
        assert (g["inputTokens"], g["outputTokens"]) == (80, 40)
        assert "output" not in g
        await assert_generation_history(c, base, g)
        assert (await c.get(base + "/providers/" + p["id"])).json()["data"]["budget"][
            "heldUsd"
        ] == 0


@pytest.mark.parametrize("usage", ["missing", "over_limit"])
async def test_fix1_truncated_unverified_usage_keeps_reservation(site, usage):
    """Simulate a provider truncating output and omitting or over-reporting usage.

    Check the history offers no estimated amount and the original reservation stays held.
    """
    c, _ = site
    async with emulator() as model:
        _, base, p = await ai_setup(c, model.base_url, maxOutputTokens=32)
        model.finish_reason = "length"
        model.usage = usage != "missing"
        model.output_tokens = 33
        response = await c.post(base + "/generations", json=request(p["id"]))
        assert response.status_code == 201, response.text
        g = response.json()["data"]
        assert g["status"] == "FAILED" and g["errorCode"] == "AI_INCOMPLETE_OUTPUT"
        assert g["costState"] == "UNKNOWN" and "costUsd" not in g
        assert "inputTokens" not in g and "outputTokens" not in g and "output" not in g
        budget = (await c.get(base + "/providers/" + p["id"])).json()["data"]["budget"]
        assert budget["heldUsd"] == g["reservedUsd"] > 0
        assert budget["estimatedUsedUsd"] == 0


async def test_search_generation_by_displayed_timestamp(site):
    """Paste the full microsecond timestamp from the history list and a fragment crossing the date separator.

    Both should precisely match the visible model call.
    """
    client, _ = site
    async with emulator() as model:
        _, base, provider = await ai_setup(client, model.base_url)
        model.output = {"suggestions": ["fixture"], "basis": "fixture"}
        created = await client.post(base + "/generations", json=request(provider["id"]))
        assert created.is_success, created.text
        entry = (await client.get(base + "/generations")).json()["data"]["items"][0]
        for term in (entry["createdAt"], entry["createdAt"][8:14]):
            page = (await client.get(base + "/generations", params={"q": term})).json()["data"]
            assert page["total"] == 1 and page["items"][0]["id"] == entry["id"], term


async def test_history_caller_and_usage_share_the_period_and_filter_scope(site):
    """Compare the paginated list, complete usage totals, and the actual authenticated initiator."""
    from srv.ai.models import AiGenerationRow

    c, db = site
    async with emulator() as model:
        _, base, provider = await ai_setup(c, model.base_url)
        employee = (await c.get("/api/v1/account")).json()["data"]
        model.output = {"suggestions": ["fixture"], "basis": "fixture"}
        generations = []
        for _ in range(2):
            result = await c.post(base + "/generations", json=request(provider["id"]))
            assert result.status_code == 201, result.text
            generations.append(result.json()["data"])
        alias = orm_alias(db.settings)

        def backdate():
            AiGenerationRow.objects.using(alias).filter(business_id=generations[0]["id"]).update(
                created_at=database_utc(alias) - timedelta(days=45)
            )

        await run_orm_transaction(alias, backdate)
        for period, count in {"ALL": 2, "12M": 2, "30D": 1, "7D": 1, "24H": 1}.items():
            params = {"period": period, "status": "SUCCEEDED", "q": "boundary_suggestion"}
            response = await c.get(base + "/generations", params={**params, "size": 1})
            assert response.status_code == 200, response.text
            listing = response.json()["data"]
            assert listing["total"] == count and len(listing["items"]) == 1
            assert listing["items"][0]["actorId"] == employee["id"]
            assert listing["items"][0]["actorName"] == employee["displayName"]
            response = await c.get(base + "/generations/usage", params=params)
            assert response.status_code == 200, response.text
            usage = response.json()["data"]
            assert usage["period"] == period
            for field in ("costUsd", "inputTokens", "outputTokens"):
                assert sum(bucket[field] for bucket in usage["points"]) == pytest.approx(
                    generations[1][field] * count
                )
        rejected = await c.get(base + "/generations/usage", params={"period": "INVALID"})
        assert rejected.status_code == 400
        empty = await c.get(
            base + "/generations/usage", params={"period": "7D", "status": "FAILED"}
        )
        assert empty.status_code == 200, empty.text
        assert len(empty.json()["data"]["points"]) == 7
        assert not any(bucket["inputTokens"] for bucket in empty.json()["data"]["points"])
        filters = {
            "purpose": "BOUNDARY_SUGGESTION,FAILURE_ANALYSIS",
            "statuses": "SUCCEEDED,FAILED",
            "caller": employee["displayName"],
            "actorId": employee["id"],
            "fromAt": generations[1]["createdAt"],
            "costMin": "0",
            "costMax": f"{generations[1]['costUsd']:.6f}",
        }
        response = await c.get(base + "/generations", params={**filters, "size": 1})
        assert response.status_code == 200, response.text
        data = response.json()["data"]
        assert data["total"] == 1 and [row["id"] for row in data["items"]] == [generations[1]["id"]]
        aggregated = await c.get(base + "/generations/usage", params=filters)
        assert aggregated.status_code == 200, aggregated.text
        points = aggregated.json()["data"]["points"]
        assert sum(row["inputTokens"] for row in points) == generations[1]["inputTokens"]
        for invalid in (
            {"purpose": "CASE_DRAFT,CONVERSATION"},
            {"status": "SUCCEEDED,FAILED"},
            {"statuses": "SUCCEEDED,UNKNOWN"},
            {"statuses": ",".join(["FAILED"] * 7)},
            {"actorId": "not-an-id"},
            {"fromAt": "2026-01-02"},
            {"fromAt": "2026-01-02T00:00:00Z", "toAt": "2026-01-01T00:00:00Z"},
            {"costMin": "1.0000001"},
            {"costMin": "2", "costMax": "1"},
        ):
            for suffix in ("", "/usage"):
                rejected = await c.get(base + "/generations" + suffix, params=invalid)
                assert rejected.status_code == 400, rejected.text


async def test_history_filters_exact_disabled_member_and_respects_workspace_scope(site):
    """Keep historical results for disabled members and omit foreign candidates from the scoped directory."""
    c, _ = site
    async with emulator() as model:
        workspace_id, base, provider = await ai_setup(c, model.base_url)
        member_email = "former-operator@example.com"
        member_id = await new_member(c, workspace_id, member_email, role="EDITOR")
        viewer_email = "read-only@example.com"
        await new_member(c, workspace_id, viewer_email)
        foreign_workspace = await workspace(c, "foreign")
        foreign = await new_member(c, foreign_workspace, "foreign-member@example.com")

        model.output = {"suggestions": ["fixture"], "basis": "fixture"}
        owner = await c.post(base + "/generations", json=request(provider["id"]))
        assert owner.status_code == 201, owner.text
        async with client(c, member_email) as member:
            call = await member.post(base + "/generations", json=request(provider["id"]))
            assert call.status_code == 201, call.text
            model.output = {"bogus": "invalid suggestions"}
            failed = await member.post(base + "/generations", json=request(provider["id"]))
            assert failed.status_code == 201, failed.text
        calls = [call.json()["data"], failed.json()["data"]]
        assert {row["status"] for row in calls} == {"SUCCEEDED", "FAILED"}
        assert (
            await c.patch(f"/api/v1/admin/users/{member_id}", json={"disabled": True})
        ).is_success

        async with client(c, viewer_email) as viewer:
            directory = f"/api/v1/workspaces/{workspace_id}/members"
            candidates = await viewer.get(directory, params={"q": "former-operator", "size": 1})
            assert candidates.status_code == 200, candidates.text
            choices = candidates.json()["data"]["items"]
            assert [(row["userId"], row["userDisabled"]) for row in choices] == [(member_id, True)]
            exact = await viewer.get(directory, params={"userId": member_id})
            assert exact.json()["data"]["items"] == choices
            assert (await viewer.get(directory, params={"userId": foreign})).json()["data"][
                "items"
            ] == []
            foreign_directory = f"/api/v1/workspaces/{foreign_workspace}/members"
            assert (await viewer.get(foreign_directory)).status_code in {403, 404}

            filters = {"actorId": member_id, "statuses": "SUCCEEDED,FAILED"}
            visible = (await viewer.get(base + "/generations", params=filters)).json()["data"]
            assert visible["total"] == 2
            assert {row["id"] for row in visible["items"]} == {row["id"] for row in calls}
            usage = (await viewer.get(base + "/generations/usage", params=filters)).json()["data"]
            assert sum(point["inputTokens"] for point in usage["points"]) == sum(
                row.get("inputTokens", 0) for row in calls
            )
            only_failed = await viewer.get(
                base + "/generations", params={**filters, "status": "FAILED"}
            )
            assert [row["id"] for row in only_failed.json()["data"]["items"]] == [calls[1]["id"]]
            empty = await viewer.get(base + "/generations", params={"actorId": foreign})
            assert empty.json()["data"]["total"] == 0
