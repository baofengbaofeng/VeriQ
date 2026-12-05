"""Verify manual testing and defect retesting through production workspace HTTP."""

from uuid import uuid4

from employee_fixture import login, setup, workspace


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
