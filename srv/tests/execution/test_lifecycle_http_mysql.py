"""Lifecycle acceptance uses an independent maintenance identity to access the real database.

Checking cursor advancement and current revocation while retaining physical stop and cleanup results. Tests write only
synthetic rows, start no executor, and do not interpret logical expiry as device stop.
"""

import datetime
import dataclasses
import uuid
from collections.abc import Awaitable, Callable
from typing import Any, cast

import httpx
import pytest

import test_auth
import test_lease_mysql
import test_workspace
from srv.devices.models import RuntimeRow, RuntimeBindingRow
from srv.execution.models import (
    AttemptEventRow,
    AttemptRow,
    CapacityPoolRow,
    CaseExecutionRow,
    ExecutionPlanRow,
    JobRow,
    MaintenanceReceiptRow,
    ResourceLeaseRow,
    RunRow,
)
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_connection, run_orm_transaction
from srv.persistence.optional_values import ABSENT_TIME
from srv.reports.models import ArtifactRow, AttemptUploadRow
from srv.workspaces.models import ServiceTokenRow
from srv.core import clock, token_digest
from srv.core import validation

Site = tuple[httpx.AsyncClient, Database]
PATH = "/internal/v1/maintenance/lifecycle/expire"
PRIVATE = "synthetic-private-lifecycle-payload"

# Existing fixture helpers lack type annotations; declare only verified call signatures here, while execution
# still uses the original functions to retain real identity governance and database guards.
create_workspace = cast(
    Callable[[httpx.AsyncClient, str], Awaitable[str]], test_workspace.workspace
)
create_device = cast(
    Callable[[httpx.AsyncClient, str], Awaitable[dict[str, Any]]], test_lease_mysql.device
)
setup_admin = cast(Callable[[httpx.AsyncClient], Awaitable[httpx.Response]], test_auth.setup)
login_admin = cast(Callable[[httpx.AsyncClient], Awaitable[httpx.Response]], test_auth.login)


def checked(response: httpx.Response, status: int, code: str | None = None) -> dict[str, Any]:
    """Reject private synthetic markers before any response comparison or schema validation.

    Preventing assertion differences from writing retained raw payloads to logs. The error message is fixed and does not
    append the response body to failure output.
    """
    authorization = response.request.headers.get("authorization", "")
    sensitive = [PRIVATE, "a" * 64, "b" * 64]
    if authorization.startswith("Bearer ") and len(authorization[7:]) >= 20:
        sensitive.append(authorization[7:])
    for cookie in response.request.headers.get("cookie", "").split(";"):
        value = cookie.partition("=")[2].strip()
        if len(value) >= 20:
            sensitive.append(value)
    if any(value in response.text for value in sensitive):
        pytest.fail("Response exposed private fixture data", pytrace=False)
    assert response.status_code == status
    assert response.headers["content-type"].startswith("application/json")
    assert response.headers["cache-control"] == "no-store"
    body: dict[str, Any] = response.json()
    assert body["requestId"] == response.headers["x-request-id"]
    assert body["requestId"]
    if code:
        assert body["code"] == code
        assert "data" not in body
        validation.validate_api("ErrorEnvelope", body)
    return body


async def initialized(site: Site) -> tuple[httpx.AsyncClient, Database, str]:
    """Use the existing guard fixture to create a real administrator and workspace, and remove the pre-validation hook.

    Private markers are always checked before business assertions. The database name and table allowlist remain fully
    guarded by the existing fixture.
    """
    client, database = site
    client.event_hooks["response"].clear()
    assert (await setup_admin(client)).status_code == 201
    assert (await login_admin(client)).status_code == 200
    workspace_id: str = await create_workspace(client, "alpha")
    return client, database, workspace_id


async def maintenance_token(
    client: httpx.AsyncClient,
    workspace_id: str,
    operations: list[str] | None = None,
    purpose: str = "MAINTENANCE",
) -> tuple[str, dict[str, Any]]:
    """Identity governance must go through the real employee management endpoints.

    The one-time token in the issuance response is only for the request header and must not be appended to assertion
    diagnostics. Parameters allow constructing an independent identity with another purpose or without the exact
    operation.
    """
    account = await client.post(
        f"/api/v1/workspaces/{workspace_id}/service-accounts", json={"name": "Lifecycle observer"}
    )
    assert account.status_code == 201
    account_id: str = account.json()["data"]["id"]
    payload: dict[str, Any] = {"purpose": purpose}
    if purpose == "MAINTENANCE":
        payload["operations"] = operations or ["lifecycle/expire", "capacity/reconcile"]
    issued = await client.post(
        f"/api/v1/workspaces/{workspace_id}/service-accounts/{account_id}/tokens", json=payload
    )
    assert issued.status_code == 201
    return account_id, issued.json()["data"]


# The request helper explicitly exposes the idempotency key and batch cursor, retaining keyword arguments
# so negative cases can clearly distinguish same-key variants without hiding request fields.
# pylint: disable-next=too-many-arguments
async def expire(
    client: httpx.AsyncClient,
    workspace_id: str,
    token: dict[str, Any],
    *,
    key: str | None = None,
    limit: int = 1,
    cursor: str = "",
) -> httpx.Response:
    """Each advance uses a new idempotency key by default, while an explicit key is used for receipt replay.

    Conflict acceptance; calls always target the publicly registered maintenance route. An empty cursor is still sent
    according to the actual online-phase semantics.
    """
    return await client.post(
        PATH,
        json={"workspaceId": workspace_id, "limit": limit, "cursor": cursor},
        headers={
            "Authorization": "Bearer " + token["token"],
            "Idempotency-Key": key or str(uuid.uuid4()),
        },
    )


@dataclasses.dataclass(frozen=True)
class AttemptSpec:
    """The attempt fixture groups independently variable retention and capacity facts into an explicit record.

    Defaults correspond to a completed, cleanable synthetic validation job. Each test overrides only fields that need to
    diverge from the default state without affecting real service configuration.
    """

    phase: str = "FINISHED"
    capacity: str = "RELEASED"
    owner_state: str = "FINISHED"
    cleanup: str = "SUCCEEDED"
    sequence: int = 0
    expired: bool = True
    run_state: str | None = None


# The same attempt's foreign keys and protection conditions must be constructed together; explicit keywords
# precisely distinguish each filter counterexample without packing in implicit configuration.
def seed_attempt(
    alias: str,
    workspace_id: str,
    actor: str,
    spec: AttemptSpec | None = None,
    identity: tuple[str | None, str | None] = (None, None),
) -> AttemptRow:
    """Construct an attempt with verifiable retention, ownership, and lease state.

    Write the record in the current transaction with all required native foreign keys.
    """
    spec = spec or AttemptSpec()
    runtime_id, attempt_id = identity
    old = clock.now() - datetime.timedelta(days=400)
    digest = token_digest.digest(workspace_id)
    attribution = {"created_by": f"USER:{actor}", "updated_by": f"USER:{actor}"}
    ArtifactRow.objects.using(alias).get_or_create(
        workspace_id=workspace_id,
        sha256=digest,
        defaults={
            "content": PRIVATE.encode(),
            "has_content": True,
            "size_bytes": 7,
            "media_type": "application/json",
            "created_at": old,
            **attribution,
        },
    )
    if runtime_id is None:
        runtime_id = str(uuid.uuid4())
        RuntimeRow.objects.using(alias).create(
            business_id=runtime_id,
            owner_user_id=actor,
            has_owner_user_id=True,
            has_owner_service_account_id=False,
            name="Synthetic observer",
            location="CONNECTED_LOCAL",
            trust_status="TRUSTED",
            capabilities={"private": PRIVATE},
            created_at=old,
            **attribution,
        )
        RuntimeBindingRow.objects.using(alias).create(
            runtime_id=runtime_id,
            workspace_id=workspace_id,
            active=True,
            shared_with_workspace=False,
            allow_credential_delivery=False,
            **attribution,
        )
    run_id, execution_id = "", ""
    if spec.run_state is not None:
        run_id, execution_id, candidate = (str(uuid.uuid4()) for _ in range(3))
        RunRow.objects.using(alias).create(
            business_id=run_id,
            workspace_id=workspace_id,
            initiator_user_id=actor,
            idempotency_key=run_id,
            request_hash=digest,
            trigger_kind="MANUAL",
            source="CONNECTED_LOCAL",
            state=spec.run_state,
            snapshot_hash=digest,
            created_at=old,
            **attribution,
        )
        CaseExecutionRow.objects.using(alias).create(
            business_id=execution_id,
            workspace_id=workspace_id,
            run_id=run_id,
            case_version_id=candidate,
            candidate_version_id=candidate,
            has_candidate_version_id=True,
            source_snapshot_hash=digest,
            variant_key=digest,
            provenance={},
            state="FINISHED",
            **attribution,
        )
    job = JobRow.objects.using(alias).create(
        business_id=str(uuid.uuid4()),
        workspace_id=workspace_id,
        kind="TEST" if run_id else "VALIDATE",
        subject_id=execution_id or str(uuid.uuid4()),
        run_id=run_id,
        has_run_id=bool(run_id),
        case_execution_id=execution_id,
        has_case_execution_id=bool(execution_id),
        state=spec.owner_state,
        outcome_value="PASSED" if spec.owner_state == "FINISHED" else "",
        has_outcome=spec.owner_state == "FINISHED",
        snapshot_hash=digest,
        manifest_hash=digest,
        required_capabilities={},
        initiator_user_id=actor,
        created_at=old,
        fence=17,
        **attribution,
    )
    return AttemptRow.objects.using(alias).create(
        business_id=attempt_id or str(uuid.uuid4()),
        workspace_id=workspace_id,
        job_id=job.business_id,
        runtime_id=runtime_id,
        attempt_no=1,
        snapshot_hash=digest,
        manifest_hash=digest,
        lease_token_hash="c" * 64,
        fencing_token=17,
        lease_expires_at=old if spec.expired else clock.now() + datetime.timedelta(days=2),
        phase=spec.phase,
        outcome_value="PASSED" if spec.phase == "FINISHED" else "",
        has_outcome=spec.phase == "FINISHED",
        capacity_state=spec.capacity,
        facts={
            "cleanup": spec.cleanup,
            "processStopped": True,
            "processStopScope": "NO_PROCESS_SPAWNED",
            "business": "PASSED",
            "private": PRIVATE,
        },
        activated_at_value=ABSENT_TIME,
        has_activated_at=False,
        finished_at_value=old if spec.phase == "FINISHED" else ABSENT_TIME,
        has_finished_at=spec.phase == "FINISHED",
        finish_hash_value="d" * 64,
        has_finish_hash=True,
        finish_receipt={"accepted": True, "fencingToken": 17},
        last_sequence=spec.sequence,
        created_at=old,
        **attribution,
    )


def seed_event(alias: str, attempt: AttemptRow, sequence: int) -> None:
    """Write an attempt event with a fixed marker.

    Endpoint acceptance uses it to distinguish sub-event deletion, metadata tombstones, and continued result
    readability.
    """
    AttemptEventRow.objects.using(alias).create(
        attempt_id=attempt.business_id,
        workspace_id=attempt.workspace_id,
        sequence=sequence,
        event_hash=token_digest.digest(str(sequence)),
        document={"private": PRIVATE},
        created_by=attempt.created_by,
        updated_by=attempt.updated_by,
    )


def seed_upload(
    alias: str, attempt: AttemptRow, *, complete=False, expired_at=None
) -> AttemptUploadRow:
    """Write a synthetic upload bound to the attempt.

    Set completion and expiry flags independently to check lifecycle filtering and raw-byte clearing.
    """
    return AttemptUploadRow.objects.using(alias).create(
        business_id=str(uuid.uuid4()),
        attempt_id=attempt.business_id,
        workspace_id=attempt.workspace_id,
        sha256="e" * 64,
        size_bytes=3,
        metadata_json={"private": PRIVATE},
        content=b"abc",
        complete=complete,
        has_expired_at=expired_at is not None,
        expired_at=expired_at or ABSENT_TIME,
        created_by=attempt.created_by,
        updated_by=attempt.updated_by,
    )


def seed_cleanup(
    alias: str, attempt: AttemptRow, actor: str, state: tuple[str, str | None]
) -> None:
    """Bind the cleanup job to an independent maintenance receipt and the original attempt.

    Construct incomplete and finished states under the current native foreign keys.
    """
    receipt = MaintenanceReceiptRow.objects.using(alias).create(
        business_id=str(uuid.uuid4()),
        workspace_id=attempt.workspace_id,
        idempotency_key=str(uuid.uuid4()),
        request_hash="f" * 64,
        receipt={"status": "FINISHED"},
        created_by=attempt.created_by,
        updated_by=attempt.updated_by,
    )
    JobRow.objects.using(alias).create(
        business_id=str(uuid.uuid4()),
        workspace_id=attempt.workspace_id,
        kind="CLEANUP",
        subject_id=receipt.business_id,
        maintenance_id=receipt.business_id,
        has_maintenance_id=True,
        origin_attempt_id=attempt.business_id,
        has_origin_attempt_id=True,
        state=state[0],
        outcome_value=state[1] or "",
        has_outcome=state[1] is not None,
        snapshot_hash=attempt.snapshot_hash,
        manifest_hash=attempt.manifest_hash,
        required_capabilities={},
        initiator_user_id=actor,
        created_by=attempt.created_by,
        updated_by=attempt.updated_by,
        created_at=clock.now(),
    )


async def scoped_execution_token(
    client: httpx.AsyncClient, database: Database, workspace_id: str, valid_account: str
) -> dict[str, Any]:
    """Separately issue a read-only execution identity through the real token management endpoint.

    The persisted plan is only for legal-scope validation and does not start execution or change maintenance permission.
    This identity serves as a wrong-purpose counterexample and is not used for a successful maintenance request.
    """
    actor = (await client.get("/api/v1/account")).json()["data"]["id"]
    plan_id = str(uuid.uuid4())
    alias = orm_alias(database.settings)
    await ExecutionPlanRow.objects.using(alias).acreate(
        business_id=plan_id,
        workspace_id=workspace_id,
        name="Synthetic scope",
        selection={},
        initiator_user_id=actor,
        revision=1,
        next_sequence=1,
        archived=False,
        created_by=f"USER:{actor}",
        updated_by=f"USER:{actor}",
        created_at=clock.now(),
    )
    execution = await client.post(
        f"/api/v1/workspaces/{workspace_id}/service-accounts/{valid_account}/tokens",
        json={"purpose": "EXECUTION", "operations": ["read"], "planIds": [plan_id]},
    )
    assert execution.status_code == 201
    result: dict[str, Any] = execution.json()["data"]
    return result


async def assert_wrong_maintenance_scopes(
    client: httpx.AsyncClient, workspace_id: str, other: str
) -> None:
    """Create identities missing the target operation, using the enrollment purpose.

    Bound to another workspace respectively through management endpoints, then access the same maintenance route item by
    item to confirm rejection. Each account is independent, preventing one wrong scope from being masked by another
    token's permissions.
    """
    for ws, operations, purpose in (
        (other, None, "MAINTENANCE"),
        (workspace_id, ["capacity/reconcile"], "MAINTENANCE"),
        (workspace_id, None, "RUNTIME_ENROLLMENT"),
    ):
        account, wrong = await maintenance_token(client, ws, operations, purpose)
        del account
        checked(await expire(client, workspace_id, wrong), 403, "MAINTENANCE_FORBIDDEN")


# Various identities are compared on the same workspace and route, retaining independent accounts and
# token variables to prove the success origin and rejection boundaries.
async def test_lifecycle_independent_identity_and_exact_workspace_operation(site: Site) -> None:
    """Administrator sessions, enrollment purposes, and device identities cannot substitute for a maintenance identity.

    Missing exact operations and cross-space tokens must also be rejected before any cleanup. A successful request then
    uses an independent client without an employee session to prove the authorization origin.
    """
    client, database, workspace_id = await initialized(site)
    other = await create_workspace(client, "other")
    valid_account, valid = await maintenance_token(client, workspace_id)
    execution = await scoped_execution_token(client, database, workspace_id, valid_account)
    checked(await expire(client, workspace_id, execution), 403, "MAINTENANCE_FORBIDDEN")
    payload = {"workspaceId": workspace_id, "limit": 1}
    headers = {"Idempotency-Key": str(uuid.uuid4())}
    checked(await client.post(PATH, json=payload, headers=headers), 401, "SERVICE_TOKEN_INVALID")
    for authorization in ("Basic invalid", "Bearer invalid"):
        expected = 401 if authorization.startswith("Basic") else 403
        checked(
            await client.post(
                PATH, json=payload, headers={**headers, "Authorization": authorization}
            ),
            expected,
            "SERVICE_TOKEN_INVALID" if expected == 401 else "MAINTENANCE_FORBIDDEN",
        )
    await assert_wrong_maintenance_scopes(client, workspace_id, other)
    runtime = await create_device(client, workspace_id)
    checked(
        await expire(client, workspace_id, {"token": runtime["deviceToken"]}),
        403,
        "MAINTENANCE_FORBIDDEN",
    )
    async with httpx.AsyncClient(base_url=str(client.base_url)) as external:
        result = checked(await expire(external, workspace_id, valid), 200)["data"]
        validation.validate_api("MaintenanceDTO", result)
        assert result == {
            "id": result["id"],
            "status": "FINISHED",
            "processedCount": 0,
            "hasMore": True,
            "nextCursor": "offline:",
        }


@pytest.mark.parametrize("change", ["revoke", "disable", "archive", "expire"])
async def test_lifecycle_current_revocation_precedes_receipt_replay(
    site: Site, change: str
) -> None:
    """After a successful receipt has been generated for the same key, recheck the current token, account.

    Workspace state, preventing idempotent replay from bypassing later revocation. Except for time expiry, state changes
    go through real governance endpoints.
    """
    client, database, workspace_id = await initialized(site)
    account, token = await maintenance_token(client, workspace_id)
    key = str(uuid.uuid4())
    first = checked(await expire(client, workspace_id, token, key=key), 200)["data"]
    assert checked(await expire(client, workspace_id, token, key=key), 200)["data"] == first
    path = f"/api/v1/workspaces/{workspace_id}/service-accounts/{account}"
    if change == "revoke":
        assert (
            await client.post(path + f"/tokens/{token['id']}/revoke", json={})
        ).status_code == 200
    elif change == "disable":
        assert (await client.post(path + "/disable", json={})).status_code == 200
    elif change == "archive":
        assert (await client.delete(f"/api/v1/workspaces/{workspace_id}")).status_code == 200
    else:
        alias = orm_alias(database.settings)
        assert (
            await ServiceTokenRow.objects.using(alias)
            .filter(business_id=token["id"])
            .aupdate(
                expires_at=clock.now() - datetime.timedelta(days=1),
            )
            == 1
        )
    checked(await expire(client, workspace_id, token, key=key), 403, "MAINTENANCE_FORBIDDEN")
    checked(await expire(client, workspace_id, token), 403, "MAINTENANCE_FORBIDDEN")


async def test_lifecycle_validation_and_idempotent_payload_conflicts(site: Site) -> None:
    """The actual maintenance handler requires a workspace, bounded batch, legal phase cursor.

    Bounded idempotency key; changing the operation or any request parameter under the same key cannot reuse the old
    receipt. After the negative cases, replay the original request again to confirm the receipt was not overwritten.
    """

    client, database, workspace_id = await initialized(site)
    account, token = await maintenance_token(client, workspace_id)
    del account, database
    headers = {"Authorization": "Bearer " + token["token"], "Idempotency-Key": str(uuid.uuid4())}
    for payload, code in (
        ({"limit": 1}, "WORKSPACE_REQUIRED"),
        ({"workspaceId": workspace_id, "limit": 0}, "INVALID_REQUEST"),
        ({"workspaceId": workspace_id, "limit": 10001}, "INVALID_REQUEST"),
        ({"workspaceId": workspace_id, "limit": True}, "INVALID_REQUEST"),
        ({"workspaceId": workspace_id, "limit": 1, "cursor": "online"}, "INVALID_CURSOR"),
        ({"workspaceId": workspace_id, "limit": 1, "cursor": "unknown:"}, "INVALID_CURSOR"),
        ({"workspaceId": workspace_id, "limit": 1, "cursor": "x" * 241}, "INVALID_REQUEST"),
    ):
        checked(await client.post(PATH, json=payload, headers=headers), 400, code)
    for key in ("", "k" * 161):
        checked(
            await client.post(
                PATH,
                json={"workspaceId": workspace_id, "limit": 1},
                headers={**headers, "Idempotency-Key": key},
            ),
            400,
            "IDEMPOTENCY_KEY_REQUIRED",
        )
    key = str(uuid.uuid4())
    first = checked(await expire(client, workspace_id, token, key=key), 200)["data"]
    checked(
        await expire(client, workspace_id, token, key=key, limit=2), 409, "IDEMPOTENCY_CONFLICT"
    )
    checked(
        await expire(client, workspace_id, token, key=key, cursor="offline:"),
        409,
        "IDEMPOTENCY_CONFLICT",
    )
    checked(
        await client.post(
            "/internal/v1/maintenance/capacity/reconcile",
            json={"workspaceId": workspace_id, "limit": 1, "cursor": ""},
            headers={**headers, "Idempotency-Key": key},
        ),
        409,
        "IDEMPOTENCY_CONFLICT",
    )
    assert checked(await expire(client, workspace_id, token, key=key), 200)["data"] == first


@dataclasses.dataclass(frozen=True)
class LifecycleGraph:
    """The pagination fixture exposes only stable identifiers for verifying persistence effects; online sub-records.

    Another-space data stay independent to prevent accidentally widening the cleanup scope. Identity credentials are
    always issued separately by real management endpoints.
    """

    attempt_id: str
    second_id: str
    other_attempt_id: str
    upload_ids: list[str]
    other_upload_id: str


async def seed_lifecycle_graph(
    database: Database, workspace_id: str, other: str, actor: str
) -> LifecycleGraph:
    """The online graph contains two ordered terminal records; the first has two events and two uploads.

    Another workspace keeps raw payloads of the same kinds as isolation controls. Identifier ordering is fixed, ensuring
    each page's effect under a one-item budget has an independent expectation.
    """
    alias = orm_alias(database.settings)

    def seed_graph():
        attempt = seed_attempt(
            alias,
            workspace_id,
            actor,
            AttemptSpec(sequence=2),
            identity=(None, "00000000-0000-4000-8000-000000000001"),
        )
        second = seed_attempt(
            alias,
            workspace_id,
            actor,
            AttemptSpec(cleanup="NOT_REQUIRED"),
            identity=(None, "00000000-0000-4000-8000-000000000002"),
        )
        other_attempt = seed_attempt(alias, other, actor, AttemptSpec(sequence=1))
        for sequence in (1, 2):
            seed_event(alias, attempt, sequence)
        seed_event(alias, other_attempt, 1)
        uploads = [seed_upload(alias, attempt) for _ in range(2)]
        other_upload = seed_upload(alias, other_attempt)
        return LifecycleGraph(
            attempt.business_id,
            second.business_id,
            other_attempt.business_id,
            [row.business_id for row in uploads],
            other_upload.business_id,
        )

    graph = await run_orm_transaction(alias, seed_graph)
    return graph


async def online_snapshot(
    database: Database, graph: LifecycleGraph
) -> tuple[list[int], list[tuple[datetime.datetime | None, bytes]]]:
    """Each page reads metadata tombstones, fence completion facts, and remaining sub-records.

    Returning comparable payload snapshots to prove replaying the same receipt has no extra side effects. The completion
    marker is deleted before all sub-payloads, so retention facts are checked on every page.
    """
    alias = orm_alias(database.settings)

    def inspect_snapshot():
        attempt = AttemptRow.objects.using(alias).get(business_id=graph.attempt_id)
        assert attempt.facts["metadataExpiredAt"] and "private" not in attempt.facts
        assert attempt.fencing_token == 17 and attempt.finish_hash == "d" * 64
        assert attempt.finish_receipt == {"accepted": True, "fencingToken": 17}
        assert attempt.phase == "FINISHED" and attempt.capacity_state == "RELEASED"
        assert attempt.facts["processStopScope"] == "NO_PROCESS_SPAWNED"
        retained = list(
            AttemptEventRow.objects.using(alias)
            .filter(attempt_id=graph.attempt_id)
            .order_by("sequence")
            .values_list("sequence", flat=True)
        )
        uploads = []
        for item in graph.upload_ids:
            upload = AttemptUploadRow.objects.using(alias).get(business_id=item)
            uploads.append((upload.expired_at if upload.has_expired_at else None, upload.content))
        return retained, uploads

    return await run_orm_connection(alias, inspect_snapshot)


async def assert_lifecycle_graph_retired(database: Database, graph: LifecycleGraph) -> None:
    """Finally verify both target records are expired and upload payloads cleared, while another space's facts, events.

    Uploads remain intact, avoiding a conclusion based only on processed count. Retention expiration does not change an
    existing physical stop scope.
    """
    alias = orm_alias(database.settings)

    def inspect_retired():
        attempts = AttemptRow.objects.using(alias)
        assert attempts.get(business_id=graph.second_id).facts["metadataExpiredAt"]
        uploads = AttemptUploadRow.objects.using(alias)
        for item in graph.upload_ids:
            upload = uploads.get(business_id=item)
            assert upload.has_expired_at and upload.content == b""
        assert attempts.get(business_id=graph.other_attempt_id).facts["private"] == PRIVATE
        assert (
            AttemptEventRow.objects.using(alias).filter(attempt_id=graph.other_attempt_id).count()
            == 1
        )
        upload = uploads.get(business_id=graph.other_upload_id)
        assert not upload.has_expired_at and upload.content == b"abc"

    await run_orm_connection(alias, inspect_retired)


# Database facts and receipts before and after pagination must be compared in one continuous scenario;
# splitting the test would lose the causal relation between same-key replay and cross-page advancement.
async def test_lifecycle_one_item_effects_replay_and_bounded_phase_termination(site: Site) -> None:
    """A one-item budget clears events and incomplete uploads over multiple calls.

    Each replay keeps the same receipt without repeated side effects, and later new keys advance the cursor to the final
    phase. Metadata is tombstoned first, completion results and the fence are retained, and another workspace's payload
    stays unchanged.
    """
    client, database, workspace_id = await initialized(site)
    other = await create_workspace(client, "other")
    token = (await maintenance_token(client, workspace_id))[1]
    actor = (await client.get("/api/v1/account")).json()["data"]["id"]
    graph = await seed_lifecycle_graph(database, workspace_id, other, actor)
    cursor, cursors = "", []
    for page in range(14):
        key = str(uuid.uuid4())
        result = checked(await expire(client, workspace_id, token, key=key, cursor=cursor), 200)[
            "data"
        ]
        validation.validate_api("MaintenanceDTO", result)
        before_replay = await online_snapshot(database, graph)
        if page < 2:
            assert before_replay[0] == ([2] if page == 0 else [])
            assert result["processedCount"] == 1
        if page <= 3:
            assert sum(item[0] is not None for item in before_replay[1]) == max(0, page - 1)
        assert (
            checked(await expire(client, workspace_id, token, key=key, cursor=cursor), 200)["data"]
            == result
        )
        assert await online_snapshot(database, graph) == before_replay
        if not result["hasMore"]:
            assert "nextCursor" not in result
            break
        cursor = result["nextCursor"]
        cursors.append(cursor)
    else:
        pytest.fail("Lifecycle did not terminate within the fixture page bound")
    assert {value.partition(":")[0] for value in cursors} == {
        "online",
        "offline",
        "exports",
        "uploads",
        "imports",
        "model-cache",
        "provenance",
        "cache",
    }
    assert "online:" + graph.attempt_id in cursors
    await assert_lifecycle_graph_retired(database, graph)


def seed_protected_graph(alias: str, workspace_id: str, actor: str) -> tuple[list[str], str, str]:
    """The protection graph persists unreleased occupancy, incomplete owners, failed cleanup.

    Incomplete dependencies separately, and includes one eligible record as an execution control. All records share one
    maintenance page so item-by-item protection and actual progress can be checked.
    """
    protected = []
    for values in (
        {"capacity": "HELD"},
        {"capacity": "QUARANTINED"},
        {"owner_state": "RUNNING"},
        {"run_state": "RUNNING"},
        {"cleanup": "FAILED"},
    ):
        options: dict[str, Any] = dict(values)
        row = seed_attempt(alias, workspace_id, actor, AttemptSpec(**options))
        protected.append(row.business_id)
        seed_event(alias, row, 1)
    leased = seed_attempt(alias, workspace_id, actor)
    seed_event(alias, leased, 1)
    protected.append(leased.business_id)
    CapacityPoolRow.objects.using(alias).create(key="synthetic-protected-pool", limit=2, used=1)
    ResourceLeaseRow.objects.using(alias).create(
        attempt_id=leased.business_id,
        workspace_id=workspace_id,
        pool_key="synthetic-protected-pool",
        state="HELD",
        created_by=leased.created_by,
        updated_by=leased.updated_by,
    )
    pending = seed_attempt(alias, workspace_id, actor)
    protected.append(pending.business_id)
    seed_event(alias, pending, 1)
    seed_cleanup_state = ("FINISHED", "FAILED")
    seed_cleanup(alias, pending, actor, seed_cleanup_state)
    unfinished = seed_attempt(alias, workspace_id, actor)
    protected.append(unfinished.business_id)
    seed_event(alias, unfinished, 1)
    seed_cleanup(alias, unfinished, actor, ("QUEUED", None))
    eligible = seed_attempt(alias, workspace_id, actor)
    eligible_id = eligible.business_id
    return protected, eligible_id, leased.business_id


async def assert_protected_graph(database: Database, graph: tuple[list[str], str, str]) -> None:
    """Protected attempts must retain private facts and raw events, while the cleanable control is tombstoned.

    Resource leases and pool occupancy stay unchanged. This check does not infer physical stop or successful release
    from the logical terminal state.
    """
    alias = orm_alias(database.settings)

    def verify_preserved():
        attempts = AttemptRow.objects.using(alias)
        for item in graph[0]:
            row = attempts.get(business_id=item)
            assert "metadataExpiredAt" not in row.facts
            assert row.facts["private"] == PRIVATE and row.fencing_token == 17
            assert AttemptEventRow.objects.using(alias).filter(attempt_id=item, sequence=1).exists()
        assert attempts.get(business_id=graph[1]).facts["metadataExpiredAt"]
        assert (
            ResourceLeaseRow.objects.using(alias)
            .get(attempt_id=graph[2], pool_key="synthetic-protected-pool")
            .state
            == "HELD"
        )
        assert CapacityPoolRow.objects.using(alias).get(key="synthetic-protected-pool").used == 1

    await run_orm_connection(alias, verify_preserved)


# Same-page protection counterexamples and the cleanable control share one maintenance request; keep each
# row's identifier to check item by item that fences and events were not mistakenly deleted.
async def test_lifecycle_protects_capacity_owner_and_unsuccessful_cleanup(site: Site) -> None:
    """An attempt at its retention deadline must still have released capacity, a finished owner.

    Successful dependent cleanup; quarantined occupancy must not be disguised as a stop by logical expiry. The same page
    includes a cleanable control, confirming the rejection is not the entire maintenance entrance being unexecuted.
    """
    client, database, workspace_id = await initialized(site)
    token = (await maintenance_token(client, workspace_id))[1]
    actor = (await client.get("/api/v1/account")).json()["data"]["id"]
    alias = orm_alias(database.settings)
    graph = await run_orm_transaction(
        alias, lambda: seed_protected_graph(alias, workspace_id, actor)
    )
    result = checked(await expire(client, workspace_id, token, limit=20), 200)["data"]
    assert result["nextCursor"] == "offline:" and result["processedCount"] == 1
    await assert_protected_graph(database, graph)
