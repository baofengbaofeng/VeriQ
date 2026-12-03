"""Check read and write boundaries of expired generated content through real employee sessions.

Verify history retains only independently verified state and billing fields.
"""

from __future__ import annotations

import json
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256
from typing import Any, NoReturn, TYPE_CHECKING, cast
from uuid import uuid4

import httpx
import jsonschema
import pytest

import employee_fixture
from response_guard_fixture import FixtureGuard

from srv.ai.providers import DraftContext, ProviderGateway
from srv.persistence.db import Database
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction

if TYPE_CHECKING:
    from srv.ai.models import AiGenerationRow

type Site = tuple[httpx.AsyncClient, Database]
type ResponseValidator = Callable[[httpx.Response], Awaitable[None]]
type ResponseGuardHook = Callable[[httpx.Response, ResponseValidator], Awaitable[None]]
_setup = cast(Callable[[httpx.AsyncClient], Awaitable[httpx.Response]], employee_fixture.setup)
_login = cast(Callable[[httpx.AsyncClient], Awaitable[httpx.Response]], employee_fixture.login)
workspace = cast(Callable[[httpx.AsyncClient, str], Awaitable[str]], employee_fixture.workspace)

_PROVIDER_URL = f"http://127.0.0.1:{int(os.environ.get('VERIQ_TEST_MODEL_PORT', '18890'))}/v1"
_PROVIDER_KEY = "synthetic-expiry-provider-key"
_OLD_OUTPUT = {"suggestions": ["Check the empty field"], "basis": "Example requirement"}
_SIBLING_OUTPUT = {"suggestions": ["Check the enabled button"], "basis": "Sibling requirement"}
_GENERATION_MESSAGE = "Generation metadata retention has expired"
_FORBIDDEN = "WORKSPACE_FORBIDDEN"
_FORBIDDEN_MESSAGE = "Workspace permission required"
_BODY_KEYS = {"code", "message", "details", "requestId"}


def _body(response: httpx.Response) -> dict[str, Any]:
    """Report only a response structure mismatch on failure.

    Avoid parsing exceptions or diff output carrying raw response content not yet checked against the public
    schema.
    """
    try:
        body = response.json()
    except ValueError:
        raise pytest.fail.Exception("Expected a JSON response envelope", pytrace=False) from None
    if not isinstance(body, dict):
        pytest.fail("Expected a JSON response object", pytrace=False)
    return body


def _request_id(response: httpx.Response, body: dict[str, Any]) -> None:
    """Verify the request correlation identifier spans the response header and standard envelope.

    On missing or inconsistent values, output only a fixed message without disclosing response fields.
    """
    if not body.get("requestId") or body["requestId"] != response.headers.get("x-request-id"):
        pytest.fail("Response request ID is missing or differs from the header", pytrace=False)


def error_response(response: httpx.Response, status: int, code: str, message: str) -> None:
    """The fixed error envelope must have no legacy business body or extra details.

    Prevent expired projections from leaking into responses and into test failure diff output.
    """
    assert response.status_code == status
    if (
        not response.headers.get("content-type", "").startswith("application/json")
        or response.headers.get("cache-control") != "no-store"
    ):
        pytest.fail("Unexpected public error response headers", pytrace=False)
    body = _body(response)
    if (
        body.keys() != _BODY_KEYS
        or body["code"] != code
        or body["message"] != message
        or body["details"] != {}
    ):
        pytest.fail("Unexpected public error envelope", pytrace=False)
    _request_id(response, body)


def success_data(response: httpx.Response, status: int = 200) -> dict[str, Any]:
    """Read a success envelope that passed the privacy check and site schema verification.

    Then check the public response conventions of no-store caching and a consistent request identifier.
    """
    assert response.status_code == status
    assert response.headers["content-type"].startswith("application/json")
    assert response.headers["cache-control"] == "no-store"
    body = _body(response)
    _request_id(response, body)
    return cast(dict[str, Any], body["data"])


class ExpiryResponseGuard:
    """Scan known private values before the original site schema hook and authoring fixture read the body.

    Reject unexpected statuses and envelopes with fixed diagnostics.
    """

    def __init__(
        self,
        private: tuple[str, ...],
        expiry: tuple[str, str],
        setup_status: Callable[[httpx.Request], int | None] | None = None,
    ) -> None:
        """Save known synthetic credentials before the site is built and prepare the login guard.

        Only later register the key from the same client's first real response.
        """
        self._auth = FixtureGuard()
        self._private = private
        self._expiry = expiry
        self._setup_status = setup_status
        self._anonymous_csrf: str | None = None
        self._employee_cookie: str | None = None

    def _check_private(self, text: str) -> None:
        """Check synthetic business keys and the old anonymous token the current request may not carry.

        On failure emit no candidate private value, message content, or raw bytes.
        """
        if any(value in text for value in self._private) or (
            self._anonymous_csrf is not None and self._anonymous_csrf in text
        ):
            pytest.fail("Response exposed private expiry fixture data", pytrace=False)

    def _bootstrap_copy(self, response: httpx.Response) -> tuple[str, str]:
        """The anonymous installation state exempts only agreed fields and one paired anti-forgery cookie.

        Other positions in the copy are still strictly scanned for registered private values.
        """
        body = _body(response)
        data = body.get("data")
        if not isinstance(data, dict):
            pytest.fail("Setup response did not issue an anonymous CSRF token", pytrace=False)
        token = data.get("csrfToken")
        if not isinstance(token, str) or not token:
            pytest.fail("Setup response did not issue an anonymous CSRF token", pytrace=False)
        self._anonymous_csrf = token
        masked = {key: value for key, value in data.items() if key != "csrfToken"}
        return json.dumps({**body, "data": masked}), f"_xsrf={token};"

    def _check_employee_cookie(self, response: httpx.Response) -> None:
        """Privately fix the first login session and check the cookie actually sent on every later request.

        Reject any replacement or removal without showing the value.
        """
        request = response.request
        if self._employee_cookie is None:
            if (
                request.method == "POST"
                and request.url.path == "/api/v1/auth/login"
                and response.status_code == 200
            ):
                try:
                    self._employee_cookie = response.cookies.get("veriq_session")
                except httpx.CookieConflict:
                    raise pytest.fail.Exception(
                        "Login did not issue exactly one employee session cookie", pytrace=False
                    ) from None
                if not self._employee_cookie:
                    pytest.fail("Login did not issue an employee session cookie", pytrace=False)
            return

        pairs = [
            item.strip().partition("=") for item in request.headers.get("cookie", "").split(";")
        ]
        sent = [value for name, separator, value in pairs if name == "veriq_session" and separator]
        if sent != [self._employee_cookie]:
            pytest.fail("Request did not carry the original employee session", pytrace=False)
        if any(
            value.partition("=")[0].strip() == "veriq_session"
            for value in response.headers.get_list("set-cookie")
        ):
            pytest.fail("Employee session cookie was reissued or removed", pytrace=False)

    def check_archive(self, raw: bytes, request: httpx.Request) -> None:
        """Scan the file names and decompressed bytes of the compressed archive one by one.

        Keep the byte correspondence so binary decoding cannot swallow a known credential.
        """
        text = raw.decode("latin-1")
        self._check_private(text)
        self._auth.check(text, request)

    async def inspect_response(self, response: httpx.Response, validate: ResponseValidator) -> None:
        """Protect the real response starting from initial installation.

        Then check the expiry error and run the original schema hook, always keeping the response original
        unchanged.
        """
        self._check_employee_cookie(response)
        await self._auth.buffered(response)
        self._check_private(response.content.decode("latin-1"))
        cookie_prefix = ""
        if (
            self._anonymous_csrf is None
            and response.request.method == "GET"
            and response.request.url.path == "/api/v1/setup"
            and response.status_code == 200
        ):
            masked_body, cookie_prefix = self._bootstrap_copy(response)
            self._check_private(masked_body)
        for field, value in response.headers.multi_items():
            if field == "set-cookie" and cookie_prefix and value.startswith(cookie_prefix):
                value = value.removeprefix(cookie_prefix)
                cookie_prefix = ""
            self._check_private(value)
        if self._setup_status:
            expected = self._setup_status(response.request)
            if expected is not None and response.status_code != expected:
                pytest.fail("Authoring fixture returned an unexpected HTTP status", pytrace=False)
        if response.status_code == 410:
            error_response(response, 410, *self._expiry)
        try:
            await validate(response)
        except (ValueError, jsonschema.ValidationError):
            raise pytest.fail.Exception(
                "Response did not match the public OpenAPI schema", pytrace=False
            ) from None


async def owner_login(client: httpx.AsyncClient) -> str:
    """Obtain the system administrator employee session through real installation and login.

    Do this after the response guard is ready, then get the persisted subject identifier from the public
    account endpoint.
    """
    assert (await _setup(client)).status_code == 201
    assert (await _login(client)).status_code == 200
    account = success_data(await client.get("/api/v1/account"))
    assert account["systemAdmin"] is True
    return cast(str, account["id"])


async def change_membership(
    database: Database, workspace_id: str, actor_id: str, role: str | None
) -> None:
    """Adjust only the effective target workspace and subject membership records to control access.

    The same employee session keeps using its original login identity.
    """
    from srv.workspaces.models import MemberRow

    alias = orm_alias(database.settings)

    def change():
        member = MemberRow.objects.using(alias).get(workspace_id=workspace_id, user_id=actor_id)
        assert member.status == "ACTIVE"
        if role is None:
            member.delete(using=alias)
        else:
            member.role = role
            member.save(using=alias, update_fields=["role"])

    await run_orm_transaction(alias, change, lock_installation=True)


@dataclass(frozen=True)
class _AiFixture:
    """Associate real employee sessions and workspaces with synthetic generation records.

    All later reads and transactions bind to the same record identifier and workspace.
    """

    site: Site
    workspace_id: str
    generation: AiGenerationRow

    @property
    def history(self) -> str:
        """Provide a consistent workspace-scoped path for detail, cancel, manual review, and history.

        Cross-workspace checks construct an authorized path separately.
        """
        return f"/api/v1/workspaces/{self.workspace_id}/ai/generations"

    @property
    def detail(self) -> str:
        """Use the persisted synthetic generation record identifier to locate the public detail.

        Later write requests reuse this path without searching for the session again.
        """
        return f"{self.history}/{self.generation.business_id}"


async def _deny_provider_call(gateway: ProviderGateway, context: DraftContext) -> NoReturn:
    """If the access boundary triggers a model call by mistake, stop before constructing network transport.

    The fixed message contains no provider parameters, keys, or context.
    """
    del gateway, context
    pytest.fail("AI metadata expiry must never call a model", pytrace=False)


async def _create_provider(client: httpx.AsyncClient, workspace_id: str) -> dict[str, Any]:
    """Write the loopback provider configuration through the real owner and verify the key is configured.

    The test does not attempt connectivity checks or call model endpoints.
    """
    response = await client.post(
        f"/api/v1/workspaces/{workspace_id}/ai/providers",
        json={
            "name": "Local metadata fixture",
            "adapter": "OPENAI_COMPATIBLE",
            "baseURL": _PROVIDER_URL,
            "model": "metadata-fixture",
            "apiKey": _PROVIDER_KEY,
            "enabled": True,
            "monthlyBudgetUsd": 1,
            "inputUsdPerMillion": 1,
            "outputUsdPerMillion": 2,
            "maxOutputTokens": 1024,
            "maxRequestUsd": 1,
        },
    )
    provider = success_data(response, 201)
    assert provider["baseURL"] == _PROVIDER_URL
    assert provider["enabled"] is provider["keyConfigured"] is True
    assert provider["revision"] == 1
    return provider


async def _seed_generation(
    database: Database,
    workspace_id: str,
    actor_id: str,
    provider: tuple[str, int],
    *,
    sibling: bool = False,
) -> AiGenerationRow:
    """Persist a successful record from explicit synthetic output.

    Associate it with the real provider revision and employee subject, using only the actual database UTC to
    determine record age.
    """
    from srv.ai.models import AiGenerationRow

    alias = orm_alias(database.settings)

    def seed():
        provider_id, revision = provider
        now = database_utc(alias)
        created = now if sibling else now - timedelta(days=120)
        request_id = str(uuid4())
        return AiGenerationRow.objects.using(alias).create(
            business_id=str(uuid4()),
            request_id=request_id,
            request_hash=sha256(request_id.encode()).hexdigest(),
            workspace_id=workspace_id,
            provider_id=provider_id,
            actor_id=actor_id,
            created_at=created,
            month=created.strftime("%Y-%m"),
            purpose="BOUNDARY_SUGGESTION",
            status="SUCCEEDED",
            reserved_micros=250_000,
            cost_micros=125_000,
            has_cost_micros=True,
            created_by="USER:" + actor_id,
            updated_by="USER:" + actor_id,
            data={
                "providerRevision": revision,
                "output": _SIBLING_OUTPUT if sibling else _OLD_OUTPUT,
                "context": {"requirement": "Example form"},
                "provenance": [{"source": "Synthetic requirement"}],
                "diagnostics": [{"message": "Synthetic diagnostic"}],
                "inputTokens": 31,
                "outputTokens": 13,
                "pricing": {"inputUsdPerMillion": 1, "outputUsdPerMillion": 2},
            },
        )

    return await run_orm_transaction(alias, seed, lock_installation=True)


@pytest.fixture(name="veriq_response_guard", autouse=True)
def _ai_site_hook(monkeypatch: pytest.MonkeyPatch) -> ResponseGuardHook:
    """Register the provider key, loopback proxy exemption, and gateway breaker before the first request.

    Let the site's later responses reuse the same guard.
    """
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.setattr(ProviderGateway, "generate", _deny_provider_call)
    guard = ExpiryResponseGuard((_PROVIDER_KEY,), ("AI_GENERATION_EXPIRED", _GENERATION_MESSAGE))
    return guard.inspect_response


@pytest.fixture(name="active_generation")
async def _active_generation(site: Site) -> _AiFixture:
    """Create a real provider and persist a synthetic success result for metadata acceptance.

    The model gateway has a loopback test circuit breaker that rejects calls.
    """
    client, database = site
    actor_id = await owner_login(client)
    workspace_id = await workspace(client, "ai-expiry")
    provider = await _create_provider(client, workspace_id)
    from srv.ai.models import AiProviderRow

    alias = orm_alias(database.settings)
    row = await run_orm_transaction(
        alias, lambda: AiProviderRow.objects.using(alias).get(business_id=provider["id"])
    )
    assert row.workspace_id == workspace_id
    assert row.enabled and not row.deleted and row.revision == provider["revision"]
    assert row.nonce and row.ciphertext
    if _PROVIDER_KEY.encode() in row.ciphertext or "apiKey" in row.config:
        pytest.fail("Provider persisted plaintext fixture credentials", pytrace=False)
    generation = await _seed_generation(
        database, workspace_id, actor_id, (provider["id"], provider["revision"])
    )
    return _AiFixture(site, workspace_id, generation)


def _accounting(row: AiGenerationRow) -> dict[str, Any]:
    """Define the basic history projection using known fixture cost literals and an independent identifier.

    Preserve the public precision of the raw UTC time.
    """
    return {
        "id": row.business_id,
        "providerId": row.provider_id,
        "requestId": row.request_id,
        "createdAt": row.created_at.isoformat(timespec="microseconds") + "Z",
        "status": "SUCCEEDED",
        "purpose": "BOUNDARY_SUGGESTION",
        "reservedUsd": 0.25,
        "costUsd": 0.125,
        "costState": "ESTIMATED",
    }


def _live_output(dto: dict[str, Any]) -> None:
    """Live detail must actually deliver the synthetic output and fields later filtered from history.

    Establish the observed prior state before writing the expiry tombstone.
    """
    fields = {
        "output": _OLD_OUTPUT,
        "context": {"requirement": "Example form"},
        "provenance": [{"source": "Synthetic requirement"}],
        "diagnostics": [{"message": "Synthetic diagnostic"}],
        "inputTokens": 31,
        "outputTokens": 13,
        "pricing": {"inputUsdPerMillion": 1, "outputUsdPerMillion": 2},
    }
    assert {key: dto[key] for key in fields} == fields
    assert "errorCode" not in dto


async def _expire(fixture: _AiFixture) -> str:
    """Append an expiry marker only to a record matching the workspace and retaining a successful payload.

    Old output and state accounting are deliberately kept complete in the database.
    """
    from srv.ai.models import AiGenerationRow

    alias = orm_alias(fixture.site[1].settings)

    def expire():
        row = AiGenerationRow.objects.using(alias).get(
            business_id=fixture.generation.business_id,
            workspace_id=fixture.workspace_id,
        )
        assert row.status == "SUCCEEDED"
        assert row.data == fixture.generation.data and "metadataExpiredAt" not in row.data
        retired_at = database_utc(alias).isoformat(timespec="microseconds") + "Z"
        row.data = {**row.data, "metadataExpiredAt": retired_at}
        row.save(using=alias, update_fields=["data"])
        return retired_at

    return await run_orm_transaction(alias, expire, lock_installation=True)


async def _assert_retained(fixture: _AiFixture, retired_at: str) -> None:
    """Re-read the expired generation and its review/cancel audit from a new transaction.

    Prove rejected requests changed no state, accounting data, or old payload.
    """
    initial = fixture.generation
    from srv.ai.models import AiGenerationRow
    from srv.operations.models import AuditRow

    alias = orm_alias(fixture.site[1].settings)

    def verify():
        row = AiGenerationRow.objects.using(alias).get(business_id=initial.business_id)
        assert row.workspace_id == fixture.workspace_id
        assert row.actor_id == initial.actor_id and row.provider_id == initial.provider_id
        assert row.request_id == initial.request_id and row.request_hash == initial.request_hash
        assert row.created_at == initial.created_at and row.month == initial.month
        assert row.data == {**initial.data, "metadataExpiredAt": retired_at}
        assert row.has_cost_micros and (row.reserved_micros, row.cost_micros) == (250_000, 125_000)
        assert (row.status, row.purpose) == ("SUCCEEDED", "BOUNDARY_SUGGESTION")
        assert (
            not AuditRow.objects.using(alias)
            .filter(
                workspace_id=fixture.workspace_id,
                target_id=row.business_id,
            )
            .exists()
        )

    await run_orm_transaction(alias, verify)


async def _generation_request(
    client: httpx.AsyncClient, detail: str, action: str
) -> httpx.Response:
    """Issue a real detail read, a valid review rejection, or a cancel without a body.

    Error handling must not let argument parsing errors masquerade as a generation expiry rejection.
    """
    if action == "detail":
        return await client.get(detail)
    if action == "review":
        return await client.post(detail + "/review", json={"decision": "REJECT"})
    assert action == "cancel"
    return await client.post(detail + "/cancel")


@pytest.mark.parametrize("action", ["detail", "review", "cancel"])
async def test_expired_generation_route(active_generation: _AiFixture, action: str) -> None:
    """The original employee session can first read the complete successful record.

    After expiry, the specified entry points must reject while the original session, generation state, and
    review audit stay intact.
    """
    client = active_generation.site[0]
    live = success_data(await client.get(active_generation.detail))
    assert live["id"] == active_generation.generation.business_id
    _live_output(live)
    retired_at = await _expire(active_generation)
    response = await _generation_request(client, active_generation.detail, action)
    error_response(response, 410, "AI_GENERATION_EXPIRED", _GENERATION_MESSAGE)
    account = success_data(await client.get("/api/v1/account"))
    assert account["id"] == active_generation.generation.actor_id
    await _assert_retained(active_generation, retired_at)


async def test_history_keeps_accounting_and_withholds_expired_payload(
    active_generation: _AiFixture,
) -> None:
    """Same-workspace history delivers only the accounting summary and error code of the expired row.

    Another active record's independent output is still visible and the foreign workspace is empty.
    """
    client, database = active_generation.site
    generation = active_generation.generation
    sibling = await _seed_generation(
        database,
        active_generation.workspace_id,
        generation.actor_id,
        (generation.provider_id, generation.data["providerRevision"]),
        sibling=True,
    )
    before = success_data(await client.get(active_generation.history))
    initial = {row["id"]: row for row in before["items"]}
    assert initial.keys() == {generation.business_id, sibling.business_id}
    _live_output(initial[generation.business_id])
    assert initial[sibling.business_id]["output"] == _SIBLING_OUTPUT
    retired_at = await _expire(active_generation)

    history = success_data(await client.get(active_generation.history))
    rows = {row["id"]: row for row in history["items"]}
    assert len(history["items"]) == 2 and rows.keys() == initial.keys()
    assert history["total"] == 2 and history["totalPages"] == 1
    expected = {
        **_accounting(generation),
        "errorCode": "AI_GENERATION_EXPIRED",
    }
    if rows[generation.business_id] != expected:
        pytest.fail(
            "Expired history row did not retain exactly the accounting projection", pytrace=False
        )
    assert rows[sibling.business_id]["output"] == _SIBLING_OUTPUT
    assert "errorCode" not in rows[sibling.business_id]
    foreign = await workspace(client, "ai-foreign")
    assert success_data(await client.get(f"/api/v1/workspaces/{foreign}/ai/generations")) == {
        "items": [],
        "page": 1,
        "size": 25,
        "total": 0,
        "totalPages": 0,
    }
    await _assert_retained(active_generation, retired_at)


async def test_generation_authorizes_before_expiry(active_generation: _AiFixture) -> None:
    """The same cookie gets a not-found result in a foreign workspace.

    Read-only membership in the original workspace cannot write, and the system administrator is rejected
    after losing membership.
    """
    client, database = active_generation.site
    generation = active_generation.generation
    assert success_data(await client.get(active_generation.detail))["id"] == generation.business_id
    retired_at = await _expire(active_generation)
    foreign = await workspace(client, "ai-foreign")
    response = await client.get(
        f"/api/v1/workspaces/{foreign}/ai/generations/{generation.business_id}"
    )
    error_response(response, 404, "AI_GENERATION_NOT_FOUND", "Generation not found")
    await change_membership(database, active_generation.workspace_id, generation.actor_id, "VIEWER")
    response = await client.get(active_generation.detail)
    error_response(response, 410, "AI_GENERATION_EXPIRED", _GENERATION_MESSAGE)
    for action in ("review", "cancel"):
        response = await _generation_request(client, active_generation.detail, action)
        error_response(response, 403, _FORBIDDEN, _FORBIDDEN_MESSAGE)
    await change_membership(database, active_generation.workspace_id, generation.actor_id, None)
    for action in ("detail", "review", "cancel"):
        response = await _generation_request(client, active_generation.detail, action)
        error_response(response, 403, _FORBIDDEN, _FORBIDDEN_MESSAGE)
    account = success_data(await client.get("/api/v1/account"))
    assert account["id"] == generation.actor_id and account["systemAdmin"] is True
    await _assert_retained(active_generation, retired_at)
