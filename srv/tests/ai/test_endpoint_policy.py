"""Check endpoint authorization and result delivery on revocation with local deployment configuration.

Use a loopback emulator; the test sends no request to an external model provider.
"""

import asyncio

import anthropic
import httpx
import openai
import pytest
from emulator import emulator
from test_generation import ai_setup, provider_config, request
from fake_upstream import listen_upstream

from control_fixture import bind_loopback_sockets, listen_control
from srv.ai.provider_url import public_provider_config
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.ai.providers import DraftContext, ProviderGateway
from srv.core.logging_context import inbound_trace, use_trace
from srv.ai.services.ai_endpoints import endpoint_allowed
from srv.config.settings import Settings


@pytest.mark.parametrize(
    ("environment", "registered", "candidate", "permitted"),
    [
        ("production", "https://model.example/Team/v1", "HTTPS://MODEL.EXAMPLE:443/Team/v1", True),
        ("production", "https://model.example/Team/v1", "https://model.example/team/v1", False),
        ("production", "https://model.example/v1", "https://model.example:8443/v1", False),
        ("production", "https://model.example/v1", "https://model.example/v1/", False),
        ("development", "http://127.0.0.1/v1", "http://127.0.0.1:80/v1", True),
        ("development", "http://[::1]/v1", "http://[0:0:0:0:0:0:0:1]/v1", True),
        ("production", "http://127.0.0.1/v1", "http://127.0.0.1/v1", False),
        ("development", "http://localhost/v1", "http://LOCALHOST:80/v1", True),
        ("development", "http://localhost/v1", "http://127.0.0.1/v1", False),
        ("development", "http://model.example/v1", "http://model.example/v1", False),
        ("production", "http://localhost/v1", "http://localhost/v1", False),
        (
            "production",
            "https://xn--mdel-qqa.example/café",
            "https://módel.example/caf%c3%a9",
            True,
        ),
        ("production", "https://model.example/a%20b/v1", "https://model.example/a%20b/v1", True),
    ],
)
def test_endpoint_authorization_compares_full_destinations(
    environment, registered, candidate, permitted
):
    """Check that standard ports and host names match after normalization.

    Case-sensitive paths, port boundaries, and the loopback development exception are each enforced.
    """
    settings = Settings.model_construct(environment=environment, ai_allowed_base_urls=[registered])
    assert endpoint_allowed(settings, candidate) is permitted


@pytest.mark.parametrize(
    "value",
    [
        None,
        "https://user@model.example/v1",
        "https://model.example/v1?",
        "https://model.example/v1#",
        "https://model.example/v1/../test",
        "https://model.example/%2Fv1",
        "https://model.example\\v1",
        "https://model.example/\nv1",
        "https://model.example:65536/v1",
        "https://model.example:/v1",
        "https://model..example/v1",
        "https://model.example/%xx",
        "https://model.example/%0D",
        "https://model.example/%2e%2E/test",
        "https://model.example/a%5Cb",
    ],
)
def test_invalid_endpoint_cannot_be_authorized_by_an_invalid_deployment_entry(value):
    """Reject addresses with credentials, parameters, or ambiguous characters.

    Even if the deployment manifest wrongly contains the same string, such a value cannot authorize other
    illegal values.
    """
    settings = Settings.model_construct(environment="development", ai_allowed_base_urls=[value])
    assert not endpoint_allowed(settings, value)


@pytest.mark.parametrize("usage", [True, False], ids=["verified", "unknown"])
async def test_endpoint_revoked_during_generation_settles_without_exposing_output(site, usage):
    """Revoke operational authorization after the loopback service receives the request.

    Confirm the transaction records only verifiable cost and failure state, and saves or delivers no model
    body text.
    """
    client, db = site
    async with emulator() as model:
        _, base, provider = await ai_setup(client, model.base_url)
        config = Settings(
            database_url=db.settings.database_url,
            public_url=str(client.base_url).rstrip("/"),
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
            ai_allowed_base_urls=[model.base_url],
        )
        sockets = bind_loopback_sockets()
        async with listen_control(config, db, sockets):
            async with httpx.AsyncClient(
                base_url=f"http://127.0.0.1:{sockets[0].getsockname()[1]}",
                cookies=client.cookies,
                headers=dict(client.headers),
                trust_env=False,
            ) as control:
                model.wait, model.usage = True, usage
                model.output = {"suggestions": ["withheld advice"], "basis": "controlled reply"}
                model.release.clear()
                pending = asyncio.create_task(
                    control.post(base + "/generations", json=request(provider["id"]))
                )
                try:
                    await asyncio.wait_for(model.started.wait(), 5)
                    config.ai_allowed_base_urls = []
                finally:
                    model.release.set()
                response = await pending
                assert response.status_code == 422
                assert response.json()["code"] == "AI_ENDPOINT_FORBIDDEN"
                history = (await control.get(base + "/generations")).json()["data"]["items"][0]
                assert history["errorCode"] == "AI_OUTPUT_WITHHELD" and "output" not in history
                from srv.ai.models import AiGenerationRow

                alias = orm_alias(db.settings)
                ledger = await run_orm_transaction(
                    alias,
                    lambda: AiGenerationRow.objects.using(alias).get(business_id=history["id"]),
                )
                assert (
                    ledger.status == "FAILED"
                    and ledger.data["errorCode"] == "AI_ENDPOINT_FORBIDDEN"
                )
                assert "output" not in ledger.data
                assert ledger.has_cost_micros == usage
                disabled = provider_config(model.base_url, enabled=False)
                disabled.pop("apiKey")
                route = base + "/providers/" + provider["id"]
                assert (await control.put(route, json=disabled)).is_success
                assert (
                    await control.put(route, json={**disabled, "enabled": True})
                ).status_code == 422
                assert (await control.delete(route)).is_success
                assert len(model.calls) == 1


@pytest.mark.parametrize("adapter", ["OPENAI_COMPATIBLE", "ANTHROPIC"])
async def test_vendor_sdk_refuses_redirect_before_second_request(adapter, caplog):
    """A local listener returns a redirect to another local path.

    Confirm that both real provider clients submit only one request and report the redirect status.
    """
    calls = []
    outbound_ids = []
    trace_id, span_id = "a" * 32, "b" * 16
    trace = inbound_trace({"x-trace-id": trace_id, "x-cspanid": span_id}, "provider-request")

    async def redirect(request):
        """Record every outbound request made by the real SDK.

        The first destination returns a redirect, and the separate target path shows whether the client
        follows it.
        """
        if request.method != "POST":
            return httpx.Response(405)
        calls.append(request.url.path)
        outbound_ids.append((request.headers.get("x-trace-id"), request.headers.get("x-cspanid")))
        if request.url.path != "/redirected":
            return httpx.Response(307, headers={"location": "/redirected"})
        return httpx.Response(200)

    async with listen_upstream(redirect) as origin:
        endpoint = origin + "/v1"
        gateway = ProviderGateway(provider_config(endpoint, adapter=adapter), "synthetic-test-key")
        with (
            use_trace(trace),
            pytest.raises((openai.APIStatusError, anthropic.APIStatusError)) as failure,
        ):
            await gateway.generate(DraftContext({}, {}, 64))
        assert failure.value.status_code == 307
        assert len(calls) == 1 and "/redirected" not in calls
        records = [r for r in caplog.records if getattr(r, "veriq_tag", "") == "_com_http_failure"]
        assert len(records) == 1
        fields = records[0].veriq_fields
        assert outbound_ids == [(trace_id, fields["cspanid"])]
        assert fields["traceid"] == trace_id
        assert fields["spanid"] == span_id and fields["cspanid"] != span_id
        assert fields["errno"] == 307
        assert "synthetic-test-key" not in repr(fields)


async def test_provider_config_assignments_keep_public_search_url_in_sync(site):
    """Match valid addresses and historical masked values to the public list's search projection.

    When creating and updating provider configuration, revoking network authorization must not change the
    public address itself.
    """
    client, _ = site
    first = "https://api.openai.com/v1"
    second = "https://api.anthropic.com/v1"
    _, base, provider = await ai_setup(client, first)
    providers = base + "/providers"
    found = await client.get(providers, params={"q": first})
    assert found.is_success and found.json()["data"]["items"] == [provider]
    config = provider_config(second)
    config.pop("apiKey")
    updated = await client.put(f"{providers}/{provider['id']}", json=config)
    assert updated.is_success, updated.text
    visible = updated.json()["data"]
    assert visible["baseURL"] == second
    assert (await client.get(providers, params={"q": first})).json()["data"]["items"] == []
    assert (await client.get(providers, params={"q": second})).json()["data"]["items"] == [visible]
    assert (
        public_provider_config({"baseURL": "https://test:fixture@example/model"})["baseURL"]
        == "[REDACTED]"
    )


async def test_malformed_legacy_config_and_price_receipt_remain_safe_to_read_and_repair(site):
    """Simulate legacy records with credential-bearing old addresses.

    Confirm that lists and historical receipts both hide sensitive addresses while disable, repair, and frozen
    rate reads still work.
    """
    client, db = site
    async with emulator() as model:
        _, base, provider = await ai_setup(client, model.base_url)
        model.output = {"suggestions": ["prior advice"], "basis": "controlled reply"}
        history = (await client.post(base + "/generations", json=request(provider["id"]))).json()
        generation_id = history["data"]["id"]
        legacy = model.base_url.replace("http://", "http://fixture-user:fixture-secret@")
        from srv.ai.models import AiGenerationRow, AiProviderRow

        alias = orm_alias(db.settings)

        def seed_unsafe_address():
            row = AiProviderRow.objects.using(alias).get(business_id=provider["id"])
            ledger = AiGenerationRow.objects.using(alias).get(business_id=generation_id)
            row.config = {**row.config, "baseURL": legacy}
            row.public_base_url = public_provider_config(row.config)["baseURL"]
            row.has_public_base_url = True
            row.save(
                using=alias, update_fields=["config", "public_base_url", "has_public_base_url"]
            )
            ledger.data = {**ledger.data, "pricing": {**ledger.data["pricing"], "baseURL": legacy}}
            ledger.save(using=alias, update_fields=["data"])

        await run_orm_transaction(alias, seed_unsafe_address, lock_installation=True)
        listing = await client.get(base + "/providers")
        detail = await client.get(base + "/providers/" + provider["id"])
        receipt = await client.get(base + "/generations/" + generation_id)
        for response in (listing, detail, receipt):
            assert response.status_code == 200
            assert "fixture-secret" not in response.text
        displayed = detail.json()["data"]["baseURL"]
        assert listing.json()["data"]["items"][0]["baseURL"] == displayed == "[REDACTED]"
        for term, total in [("fixture-secret", 0), ("[REDACTED]", 1)]:
            filtered = await client.get(base + "/providers", params={"q": term})
            assert filtered.json()["data"]["total"] == total
        masked = receipt.json()["data"]
        assert masked["errorCode"] == "AI_OUTPUT_WITHHELD" and "output" not in masked
        assert masked["pricing"]["baseURL"] == displayed
        assert masked["pricing"]["model"] == "emulator"
        assert (
            masked["pricing"]["currency"] == "USD" and masked["pricing"]["inputUsdPerMillion"] == 1
        )
        route = base + "/providers/" + provider["id"]
        candidate = request(provider["id"])
        for path, payload in [
            (base + "/context", candidate),
            (base + "/generations", candidate),
            (route + "/connection-tests", {"requestId": candidate["requestId"]}),
            (base + "/generations/" + generation_id + "/review", {"decision": "REJECT"}),
        ]:
            denied = await client.post(path, json=payload)
            assert denied.status_code == 422 and denied.json()["code"] == "AI_ENDPOINT_FORBIDDEN"
            assert "fixture-secret" not in denied.text
        disabled = provider_config(displayed, enabled=False)
        assert (await client.put(route, json=disabled)).status_code == 422
        disabled.pop("apiKey")
        assert (await client.put(route, json=disabled)).is_success
        assert (await client.put(route, json={**disabled, "baseURL": model.base_url})).is_success
        assert len(model.calls) == 1


async def test_provider_stream_read_failure_emits_one_http_failure(caplog):
    from srv.ai.providers import _ProviderClient

    class Interrupted(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"private streamed text"
            raise httpx.ReadError("private transport detail")

    transport = httpx.MockTransport(lambda _: httpx.Response(200, stream=Interrupted()))
    caplog.set_level(20)
    async with _ProviderClient(transport=transport) as client:
        with pytest.raises(httpx.ReadError):
            async with client.stream("POST", "https://example.test/private-path") as response:
                await response.aread()
    records = [r for r in caplog.records if getattr(r, "veriq_tag", "").startswith("_com_http")]
    assert [r.veriq_tag for r in records] == ["_com_http_failure"]
    assert records[0].veriq_fields["errno"] == "ReadError"
    assert "private" not in repr(records[0].veriq_fields)
