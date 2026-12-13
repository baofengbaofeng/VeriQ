"""Exercise the authorized database evidence route, persisted replay and source revision fencing."""

from datetime import timedelta
from hashlib import sha256
from uuid import uuid4

from execution_fixture import CAPABILITIES, plan_fixture
from test_workspace import client, new_member

from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.execution.models import RunRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.quality import database_reader
from srv.quality.database_evidence import _outcome, correlation_value
from srv.quality.models import DatabaseEvidenceRow
from srv.quality.system_log_worker import _prune
from srv.resources.models import ResourceVersionRow


def test_correlation_requires_one_frozen_scalar():
    """Ambiguous, blank and structured identifiers cannot select database rows."""
    assert (
        correlation_value("run_id", "run", "attempt", "case", {"variables": {"run_id": "other"}})
        == "run"
    )
    assert (
        correlation_value(
            "order_id", "run", "attempt", "case", {"dataRow": {"values": {"order_id": 12}}}
        )
        == "12"
    )
    assert correlation_value("ATTEMPT_ID", "run", "attempt", "case", {}) == "attempt"
    for frozen in (
        {},
        {"variables": {"order_id": " "}},
        {"variables": {"order_id": {"id": "123"}}},
        {"variables": {"order_id": "2"}, "dataRow": {"values": {"order_id": "3"}}},
    ):
        assert correlation_value("order_id", "run", "attempt", "case", frozen) is None


def test_actual_redaction_prevents_a_verdict():
    from srv.quality.database_worker import bounded_rows

    for expected in ("paid", "[REDACTED]"):
        result = bounded_rows([{"state": "paid"}], ["paid"])
        assert _outcome({"field": "state", "expected": expected}, **result) == "UNVERIFIABLE"
    literal = bounded_rows([{"state": "[REDACTED]"}], ["unrelated"])
    assert _outcome({"field": "state", "expected": "[REDACTED]"}, **literal) == "SUPPORTED"


def test_verdict_requires_complete_single_row_and_unmasked_expected_value():
    """Truncated, ambiguous and absent observations do not contradict the expected business state."""
    rule = {"field": "order_state", "expected": "paid"}
    assert _outcome(rule, [{"order_state": "pending"}], False) == "INCONSISTENT"
    assert _outcome(None, [{"order_state": "pending"}], False) == "OBSERVATION"
    for rows, truncated in (
        ([], False),
        ([{}], False),
        ([{"order_state": None}], False),
        ([{"order_state": "paid"}], True),
        ([{"order_state": "paid"}] * 2, False),
    ):
        assert _outcome(rule, rows, truncated) == "UNVERIFIABLE"


async def test_database_observation_is_scoped_replayable_and_revision_fenced(site, monkeypatch):
    """Only the configured attempt and current source reach the driver and create a successful observation."""
    web, db, workspace, runtime, plan = await plan_fixture(site)
    alias = orm_alias(db.settings)
    api = f"/api/v1/workspaces/{workspace}"
    source_path = api + "/quality/evidence-connections"
    resource = await run_orm_transaction(
        alias,
        lambda: (
            ResourceVersionRow.objects.using(alias)
            .get(workspace_id=workspace, business_id=plan["environmentVersionId"])
            .resource_id
        ),
    )
    db.settings.quality_evidence_database_targets = ["MYSQL://127.0.0.1:3306/shop"]
    config = {
        "engine": "MYSQL",
        "host": "127.0.0.1",
        "port": 3306,
        "database": "shop",
        "username": "reader",
        "environmentId": resource,
        "allowExploration": True,
        "objects": [{"name": "orders", "key": "run_id", "fields": ["state"]}],
        "rules": [{"name": "paid", "object": "orders", "field": "state", "expected": "paid"}],
    }
    form = {
        "kind": "DATABASE",
        "name": "Orders",
        "enabled": True,
        "settings": config,
        "secret": "synthetic-db-password",
    }
    created = await web.post(source_path, json=form)
    assert created.status_code == 201, created.text
    source = created.json()["data"]["id"]
    run = await web.post(
        api + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert run.status_code == 202, run.text
    run_id = run.json()["data"]["runId"]
    claim = await web.post(
        "/api/v1/runtime/jobs/claim",
        json={
            "runnerId": runtime["runnerId"],
            "clientRequestId": str(uuid4()),
            "availableSlots": 1,
            "capabilities": CAPABILITIES,
        },
        headers={"Authorization": "Bearer " + runtime["deviceToken"]},
    )
    assert claim.status_code == 200, claim.text
    attempt = claim.json()["data"]["attemptId"]
    url = api + f"/runs/{run_id}/database-evidence"
    change = {
        "requestId": str(uuid4()),
        "attemptId": attempt,
        "connectionId": source,
        "object": "orders",
        "rule": "paid",
    }
    strict = url + "/verify-v2"
    selection = {**change, "connectionRevision": 1}
    seen = []

    async def read(_settings, _config, _secret, name, key, fields):
        seen.append((name, key, fields))
        return {"rows": [{"state": "paid"}], "truncated": False}

    monkeypatch.setattr(database_reader, "read_database_evidence", read)
    page = await web.get(url)
    assert page.status_code == 200, page.text
    assert page.json()["data"]["plans"][0]["attemptId"] == attempt
    await new_member(web, workspace)
    async with client(web, "member@example.com") as viewer:
        assert (await viewer.get(url)).status_code == 403
        assert (await viewer.post(url + "/verify", json=change)).status_code == 403
    for patch, status in (
        ({"value": "other"}, 400),
        ({"object": "other"}, 403),
        ({"rule": "unknown"}, 403),
        ({"attemptId": str(uuid4())}, 409),
    ):
        rejected = await web.post(url + "/verify", json={**change, **patch})
        assert rejected.status_code == status, rejected.text
    for invalid in [
        change,
        *({**selection, "connectionRevision": v} for v in (None, False, 0, "1", 1.5, 2**53)),
    ]:
        assert (await web.post(strict, json=invalid)).status_code == 400
    assert (await web.post(strict, json={**selection, "connectionRevision": 2})).status_code == 409
    assert seen == []
    assert (
        await run_orm_transaction(alias, lambda: DatabaseEvidenceRow.objects.using(alias).count())
        == 0
    )
    # Take over an interrupted reservation. The observation must not inherit its timestamp.
    actor = (await web.get("/api/v1/account")).json()["data"]["id"]
    before = now() - timedelta(minutes=3)
    await DatabaseEvidenceRow.objects.using(alias).acreate(
        workspace_id=workspace,
        business_id=str(uuid4()),
        run_id=run_id,
        attempt_id=attempt,
        connection_id=source,
        connection_revision=1,
        created_by=f"USER:{actor}",
        updated_by=f"USER:{actor}",
        request_id=change["requestId"],
        result={"fence": str(uuid4())},
        request_hash=sha256(canonical_bytes([run_id, None, False, selection])).hexdigest(),
        created_at=before,
        updated_at=before,
    )
    verified = await web.post(strict, json=selection)
    assert verified.status_code == 200, verified.text
    snapshot = verified.json()["data"]
    assert snapshot["outcome"] == "SUPPORTED" and snapshot["rows"] == [{"state": "paid"}]
    assert snapshot["observedAt"] > snapshot["createdAt"]
    assert (await web.post(strict, json=selection)).json()["data"] == snapshot
    assert (await web.post(strict, json={**selection, "connectionRevision": 2})).status_code == 409
    assert (await web.post(url + "/verify", json=change)).status_code == 409
    assert seen == [("orders", run_id, ["state"])]
    assert (await web.get(url, params={"attemptId": str(uuid4())})).json()["data"] == {
        "plans": [],
        "items": [],
    }
    original = {key: value for key, value in snapshot.items() if key != "observedAt"}
    assert (await web.get(url)).json()["data"]["items"] == [original]
    assert (await web.get(url + "?includeObservedAt=true")).json()["data"]["items"] == [snapshot]
    for invalid_query in ("1", "true&includeObservedAt=false"):
        assert (await web.get(url + "?includeObservedAt=" + invalid_query)).status_code == 400

    rows = DatabaseEvidenceRow.objects.using(alias).filter(business_id=snapshot["snapshotId"])
    recorded = await rows.values_list("created_at", flat=True).aget()
    expired = now() - timedelta(days=db.settings.metadata_retention_days + 1)
    await rows.aupdate(created_at=expired)
    assert (await web.get(url)).json()["data"]["items"] == []
    assert (await web.post(strict, json=selection)).status_code == 410
    await rows.aupdate(created_at=recorded)

    legacy = {**change, "requestId": str(uuid4())}
    saved = (await web.post(url + "/verify", json=legacy)).json()["data"]
    assert "observedAt" not in saved and saved["outcome"] == snapshot["outcome"]
    assert (await web.post(url + "/verify", json=legacy)).json()["data"] == saved
    assert len(seen) == 2

    async def revoke(*_args):
        update = {**form, "enabled": False, "revision": 1}
        disabled = await web.put(source_path + "/" + source, json=update)
        assert disabled.status_code == 200, disabled.text
        return {"rows": [{"state": "paid"}], "truncated": False}

    monkeypatch.setattr(database_reader, "read_database_evidence", revoke)
    stale = await web.post(url + "/verify", json={**change, "requestId": str(uuid4())})
    assert stale.status_code == 409, stale.text
    assert (await web.get(url)).json()["data"] == {"items": [], "plans": []}
    assert (
        await run_orm_transaction(alias, lambda: DatabaseEvidenceRow.objects.using(alias).count())
        == 2
    )
    assert (
        await run_orm_transaction(
            alias,
            lambda: (
                AuditRow.objects.using(alias)
                .filter(action="quality.database_evidence.verified")
                .count()
            ),
        )
        == 2
    )
    await (
        RunRow.objects.using(alias)
        .filter(business_id=run_id)
        .aupdate(state="FINISHED", created_at=expired)
    )
    assert (await web.get(url)).status_code == 410
    await run_orm_transaction(alias, lambda: _prune(alias, db.settings), lock_installation=True)
    assert not await rows.aexists()
