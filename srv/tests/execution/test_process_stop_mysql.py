"""Verify declaration semantics through the real stop-reconciliation endpoint and database capacity pool.

Ensuring the bound platform and fence decide authorization first; on fail-closed, retain this unknown fact and never
upgrade a declaration to remote process proof.
"""

import pytest
from test_auth import setup, login
from test_workspace import workspace
from test_lease_mysql import device, auth, claim_body, queued_browser_jobs
from srv.devices.models import RuntimeRow
from srv.execution.models import AttemptRow, CapacityPoolRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction


def _set_darwin(alias, runtime_id):
    """Replace the specified device's operating system in the current test transaction.

    Retaining other capabilities for production claim and stop handlers.
    """
    devices = RuntimeRow.objects.using(alias).filter(business_id=runtime_id)
    runtime = devices.get()
    devices.update(capabilities={**runtime.capabilities, "os": "darwin"})


@pytest.mark.parametrize(
    "os_name,scope,allowed",
    [
        ("darwin", None, False),
        ("darwin", "FULL_DESCENDANT_TREE", False),
        ("darwin", "CONTROLLED_WORKER_BROWSER", True),
        ("darwin", "NO_PROCESS_SPAWNED", True),
        ("linux", None, True),
        ("win32", None, True),
        ("linux", "CONTROLLED_WORKER_BROWSER", False),
        ("win32", "CONTROLLED_WORKER_BROWSER", False),
        (None, None, True),
        (None, "CONTROLLED_WORKER_BROWSER", False),
        (None, "FULL_DESCENDANT_TREE", False),
        (None, "NO_PROCESS_SPAWNED", False),
    ],
)
@pytest.mark.parametrize("finished", [False, True])
async def test_reconcile_scope_rejects_before_capacity_release(
    site, os_name, scope, allowed, finished
):
    """Verify each registered platform's accepted scope and the capacity pool's actual count item by item.

    A stale fence must be rejected before a scope error, and a later confirmation of a finished Attempt must
    also store this actual stop fact.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    response = await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    assert response.status_code == 200, response.text
    claim = response.json()["data"]
    alias = orm_alias(db.settings)

    def adjust_platform():
        devices = RuntimeRow.objects.using(alias).filter(business_id=d["runnerId"])
        runtime = devices.get()
        capabilities = {key: value for key, value in runtime.capabilities.items() if key != "os"}
        if os_name is not None:
            capabilities["os"] = os_name
        devices.update(capabilities=capabilities)
        if finished:
            assert (
                AttemptRow.objects.using(alias)
                .filter(business_id=claim["attemptId"])
                .update(phase="FINISHED")
                == 1
            )

    await run_orm_transaction(alias, adjust_platform, lock_installation=True)
    facts = {
        "fencingToken": claim["fencingToken"],
        "processStopped": True,
        "cleanupStatus": "PENDING",
        "stoppedAt": "2026-11-14T00:00:00Z",
    }
    if scope is not None:
        facts["processStopScope"] = scope
    base = f"/api/v1/runtime/attempts/{claim['attemptId']}/reconcile"
    stale = await c.post(
        base, json={**facts, "fencingToken": claim["fencingToken"] + 1}, headers=auth(d)
    )
    assert stale.status_code == 409 and stale.json()["code"] == "STALE_FENCE"
    result = await c.post(base, json=facts, headers=auth(d))
    assert result.status_code == (200 if allowed else 409), result.text
    if not allowed:
        assert result.json()["code"] == "PROCESS_STOP_SCOPE_INVALID"
    attempt = await AttemptRow.objects.using(alias).aget(business_id=claim["attemptId"])
    pool = await CapacityPoolRow.objects.using(alias).aget(key="00/global/browser")
    assert attempt.capacity_state == ("RELEASED" if allowed else "HELD")
    assert pool.used == (0 if allowed else 1)
    if allowed:
        assert attempt.facts["processStopped"] is True
        assert attempt.facts["stopConfirmation"] == facts
        assert attempt.facts.get("processStopScope") == scope
        assert ("processStopScope" in attempt.facts) is (scope is not None)


@pytest.mark.parametrize("finished", [False, True])
@pytest.mark.parametrize("scope", [None, "CONTROLLED_WORKER_BROWSER", "FULL_DESCENDANT_TREE"])
async def test_unknown_darwin_stop_preserves_facts_and_quarantine(site, finished, scope):
    """Call the unknown stop branch to verify database capacity quarantine and historical fact retention.

    A new failure without a scope must clear the previous scope declaration, and a legal but unconfirmed scope
    must not upgrade false into a success receipt.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    response = await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    assert response.status_code == 200, response.text
    claim = response.json()["data"]
    alias = orm_alias(db.settings)

    def preserve_prior_stop():
        _set_darwin(alias, d["runnerId"])
        attempts = AttemptRow.objects.using(alias).filter(business_id=claim["attemptId"])
        history = {
            "retained": "history",
            "processStopped": True,
            "processStopScope": "NO_PROCESS_SPAWNED",
        }
        if finished:
            attempts.update(phase="FINISHED", facts=history)
        else:
            attempts.update(facts=history)

    await run_orm_transaction(alias, preserve_prior_stop, lock_installation=True)
    facts = {
        "fencingToken": claim["fencingToken"],
        "processStopped": False,
        "cleanupStatus": "PENDING",
        "stoppedAt": "2026-11-14T00:00:00Z",
    }
    if scope is not None:
        facts["processStopScope"] = scope
    result = await c.post(
        f"/api/v1/runtime/attempts/{claim['attemptId']}/reconcile", json=facts, headers=auth(d)
    )
    assert result.status_code == 200, result.text
    assert result.json()["data"]["capacityReleased"] is False
    attempt = await AttemptRow.objects.using(alias).aget(business_id=claim["attemptId"])
    assert attempt.capacity_state == "QUARANTINED"
    assert (await CapacityPoolRow.objects.using(alias).aget(key="00/global/browser")).used == 1
    assert attempt.facts["retained"] == "history"
    assert attempt.facts["processStopped"] is False
    assert attempt.facts["stopConfirmation"] == facts
    assert ("processStopScope" in attempt.facts) is (scope is not None)
    assert attempt.facts.get("processStopScope") == scope


async def test_legacy_completed_replay_preserves_missing_scope(site):
    """A completed legacy manifest still returns idempotently by its original digest under the current identity.

    A later-registered Darwin capability must not fabricate a scope for historical facts; another digest still
    conflicts, preventing replay from modifying old stop facts.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    d = await device(c, ws)
    await queued_browser_jobs(c, db, ws, 1)
    claimed = await c.post("/api/v1/runtime/jobs/claim", json=claim_body(d), headers=auth(d))
    assert claimed.status_code == 200, claimed.text
    claim = claimed.json()["data"]
    digest = "a" * 64
    receipt = {
        "attemptId": claim["attemptId"],
        "accepted": True,
        "outcome": "PASSED",
        "manifestSha256": digest,
    }
    alias = orm_alias(db.settings)

    def preserve_finish():
        _set_darwin(alias, d["runnerId"])
        assert (
            AttemptRow.objects.using(alias)
            .filter(business_id=claim["attemptId"])
            .update(
                phase="FINISHED",
                finish_hash_value=digest,
                has_finish_hash=True,
                finish_receipt=receipt,
                facts={"outcome": "PASSED"},
            )
            == 1
        )

    await run_orm_transaction(alias, preserve_finish, lock_installation=True)
    finish = {
        "leaseToken": claim["leaseToken"],
        "fencingToken": claim["fencingToken"],
        "kind": "TEST",
        "outcome": "PASSED",
        "manifestSha256": digest,
        "lastSequence": 0,
        "cleanupStatus": "NOT_REQUIRED",
    }
    endpoint = f"/api/v1/runtime/attempts/{claim['attemptId']}/finish"
    replay = await c.post(endpoint, json=finish, headers=auth(d))
    assert replay.status_code == 200 and replay.json()["data"] == receipt, replay.text
    changed = await c.post(endpoint, json={**finish, "manifestSha256": "b" * 64}, headers=auth(d))
    assert changed.status_code == 409 and changed.json()["code"] == "FINISH_CONFLICT"
    attempt = await AttemptRow.objects.using(alias).aget(business_id=claim["attemptId"])
    assert attempt.facts == {"outcome": "PASSED"}
