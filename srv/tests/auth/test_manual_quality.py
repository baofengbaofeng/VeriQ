"""Verify manual testing and defect retesting through production workspace HTTP."""

from datetime import date, timedelta
from uuid import uuid4

from employee_fixture import client, login, new_member, setup, workspace
from execution_fixture import plan_fixture

from srv.execution.models import CaseExecutionRow
from srv.persistence.django_orm import orm_alias


def _result(response):
    assert response.is_success, response.text
    return response.json()["data"]


async def test_manual_defect_retest_preserves_original_evidence(site):
    """Finish a failed manual test, link a defect, and close only with a passing related retest."""
    web, _ = site
    assert (await setup(web)).is_success
    assert (await login(web)).is_success
    scope = await workspace(web)
    other = await workspace(web, "other")
    root = f"/api/v1/workspaces/{scope}"
    manual = root + "/manual-tests"
    defects = root + "/test-defects"
    assignment = {
        "requestId": str(uuid4()),
        "title": "Manual refund boundary",
        "steps": [
            {"instruction": "Open the order", "expected": "Order information is displayed"},
            {
                "instruction": "Open the refund form",
                "expected": "Refund is permitted within seven days",
            },
        ],
    }
    original = _result(await web.post(manual, json=assignment))
    assert original["state"] == "PENDING" and len(original["steps"]) == 2
    original_id = original["id"]
    target = f"{manual}/{original_id}"
    assert (_result(await web.post(manual, json=assignment)))["id"] == original_id
    invalid_scope = await web.get(f"/api/v1/workspaces/{other}/manual-tests/{original_id}")
    assert invalid_scope.status_code == 404
    assert (await web.post(target + "/complete", json={"revision": 1})).status_code == 422

    first = _result(
        await web.put(
            target + "/steps/1",
            json={
                "revision": 1,
                "outcome": "PASSED",
                "observation": "Order visible",
            },
        )
    )
    assert first["state"] == "IN_PROGRESS" and first["revision"] == 2
    second = {
        "revision": 2,
        "outcome": "FAILED",
        "observation": "Button stayed disabled on day six",
    }
    assert (await web.put(target + "/steps/2", json={**second, "revision": 1})).status_code == 409
    assert (
        await web.put(target + "/steps/2", json={**second, "observation": ""})
    ).status_code == 422
    recorded = _result(await web.put(target + "/steps/2", json=second))
    failed = _result(await web.post(target + "/complete", json={"revision": recorded["revision"]}))
    assert (
        failed["state"] == "FAILED" and failed["steps"][1]["observation"] == second["observation"]
    )
    options = defects + "/execution-options"
    source = {"source": "MANUAL", "size": 1, "q": "REFUND"}
    result = _result(await web.get(options, params=source))
    assert result["items"] == [
        {"id": original_id, "title": assignment["title"], "outcome": "FAILED"}
    ]
    assert result["total"] == 1
    assert _result(await web.get(options, params={**source, "page": 2}))["items"] == []
    assert _result(await web.get(options.replace(scope, other), params=source))["total"] == 0
    assert (await web.get(options + "?source=MANUAL&source=AUTOMATED")).status_code == 400
    assert (
        await web.get(options, params={"source": "MANUAL", "executionId": "invalid"})
    ).status_code == 400

    reported = _result(
        await web.post(
            defects,
            json={
                "requestId": str(uuid4()),
                "title": "Refund blocked on day six",
                "description": "Reproduced during manual verification",
                "manualExecutionId": original_id,
            },
        )
    )
    defect_target = f"{defects}/{reported['id']}"
    ready = _result(
        await web.patch(
            defect_target,
            json={
                "revision": reported["revision"],
                "state": "READY_FOR_RETEST",
                "issueKey": "QUALITY-15",
            },
        )
    )
    assert (
        await web.patch(defect_target, json={"revision": ready["revision"], "state": "CLOSED"})
    ).status_code == 422

    retest = _result(
        await web.post(
            manual,
            json={
                **assignment,
                "requestId": str(uuid4()),
                "title": "Refund boundary retest",
                "retestOfId": original_id,
            },
        )
    )
    retest_id = retest["id"]
    retest_options = {"defectId": reported["id"]}
    assert _result(await web.get(options, params=retest_options))["total"] == 0
    assert (
        await web.get(options, params={**retest_options, "source": "MANUAL"})
    ).status_code == 400
    assert (await web.get(options.replace(scope, other), params=retest_options)).status_code == 404
    for number in (1, 2):
        retest = _result(
            await web.put(
                f"{manual}/{retest_id}/steps/{number}",
                json={
                    "revision": retest["revision"],
                    "outcome": "PASSED",
                    "observation": "Verified after fix",
                },
            )
        )
    passed = _result(
        await web.post(f"{manual}/{retest_id}/complete", json={"revision": retest["revision"]})
    )
    assert passed["state"] == "PASSED" and passed["retestOfId"] == original_id
    assert _result(await web.get(options, params={**retest_options, "executionId": retest_id}))[
        "items"
    ] == [{"id": retest_id, "title": "Refund boundary retest", "outcome": "PASSED"}]
    assert (
        _result(await web.get(options, params={**source, "executionId": retest_id}))["total"] == 0
    )
    await new_member(web, scope)
    async with client(web, "member@example.com") as viewer:
        assert (await viewer.get(options, params=source)).status_code == 403
        policy_path = root + "/role-policy"
        policy = _result(await web.get(policy_path))
        policy["roles"]["VIEWER"] = ["edit"]
        _result(
            await web.put(
                policy_path, json={"version": policy["version"], "roles": policy["roles"]}
            )
        )
        assert (await viewer.get(options, params=source)).status_code == 403
    closed = _result(
        await web.patch(
            defect_target,
            json={
                "revision": ready["revision"],
                "state": "CLOSED",
                "retestExecutionId": retest_id,
            },
        )
    )
    assert closed["state"] == "CLOSED" and closed["retestExecutionId"] == retest_id
    assert (_result(await web.get(target)))["steps"] == failed["steps"]
    hits = _result(await web.get(defects, params={"q": "quality-15", "page": 1, "size": 1}))
    assert [item["id"] for item in hits["items"]] == [closed["id"]]
    created = date.fromisoformat(closed["createdAt"][:10])
    next_day = (created + timedelta(days=1)).isoformat()
    filters = {
        "q": "quality-15",
        "state": "OPEN,CLOSED",
        "source": "AUTOMATED,MANUAL",
        "from": created.isoformat(),
        "to": created.isoformat(),
        "size": 1,
    }
    filtered = _result(await web.get(defects, params=filters))
    assert filtered["items"] == hits["items"] and filtered["total"] == filtered["totalPages"] == 1
    for condition in (
        {"state": "OPEN,IN_PROGRESS"},
        {"source": "AUTOMATED"},
        {"from": next_day, "to": next_day},
        {"q": "wrong-key"},
    ):
        result = _result(await web.get(defects, params={**filters, **condition}))
        assert result["items"] == [] and result["total"] == 0
    assert _result(await web.get(defects.replace(scope, other), params=filters))["total"] == 0
    for condition in (
        {"state": "OPEN,UNKNOWN"},
        {"source": ""},
        {"to": "2026-02-30"},
        {"from": next_day},
    ):
        assert (await web.get(defects, params={**filters, **condition})).status_code == 400
    assert (await web.get(defects + "?state=OPEN&state=CLOSED")).status_code == 400

    dashboard = root + "/quality/dashboard"
    summary = _result(await web.get(dashboard, params={"days": 7}))
    assert summary["days"] == len(summary["trend"]) == 7
    assert summary["trend"][0]["day"] == summary["startDay"]
    assert summary["manual"] == {"total": 2, "passed": 1, "failed": 1, "blocked": 0}
    assert summary["defects"] == {
        "total": 1,
        "open": 0,
        "inProgress": 0,
        "readyForRetest": 0,
        "closed": 1,
    }
    assert _result(await web.get(dashboard.replace(scope, other)))["manual"]["total"] == 0
    assert (await web.get(dashboard, params={"days": 12})).status_code == 400
    assert (await web.get(dashboard + "?days=7&days=30")).status_code == 400


async def test_automated_defect_execution_options_use_exact_published_case(site):
    """Offer published failures and later passing executions of the same pinned case."""
    web, db, workspace_id, _, plan = await plan_fixture(site)
    root = f"/api/v1/workspaces/{workspace_id}"
    alias = orm_alias(db.settings)

    async def recorded_case(outcome):
        response = await web.post(
            root + f"/execution-plans/{plan['id']}/trigger",
            json={},
            headers={"Idempotency-Key": str(uuid4())},
        )
        assert response.status_code == 202, response.text
        run_id = response.json()["data"]["runId"]
        row = await CaseExecutionRow.objects.using(alias).aget(
            workspace_id=workspace_id, run_id=run_id
        )
        await (
            CaseExecutionRow.objects.using(alias)
            .filter(pk=row.id)
            .aupdate(state="FINISHED", has_outcome=True, outcome_value=outcome)
        )
        return row.business_id

    earlier = await recorded_case("PASSED")
    failed = await recorded_case("ERROR")
    later = await recorded_case("PASSED")
    options = root + "/test-defects/execution-options"
    candidates = _result(await web.get(options, params={"source": "AUTOMATED", "q": failed[:8]}))
    assert [value["id"] for value in candidates["items"]] == [failed]
    assert candidates["items"][0]["title"] and candidates["items"][0]["outcome"] == "ERROR"
    found_by_name = _result(
        await web.get(options, params={"source": "AUTOMATED", "q": candidates["items"][0]["title"]})
    )
    assert {value["id"] for value in found_by_name["items"]} == {failed}
    defect = _result(
        await web.post(
            root + "/test-defects",
            json={
                "requestId": str(uuid4()),
                "caseExecutionId": failed,
                "title": "Failure under verification",
                "description": "Record an automated failure for retest selection",
            },
        )
    )
    retests = _result(await web.get(options, params={"defectId": defect["id"]}))
    assert [value["id"] for value in retests["items"]] == [later]
    assert (
        _result(await web.get(options, params={"defectId": defect["id"], "executionId": earlier}))[
            "total"
        ]
        == 0
    )
