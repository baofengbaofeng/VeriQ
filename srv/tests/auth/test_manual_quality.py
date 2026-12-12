"""Verify manual testing and defect retesting through production workspace HTTP."""

from base64 import b64encode
from datetime import date, timedelta
from uuid import uuid4

import pytest
from employee_fixture import client, login, new_member, setup, workspace
from execution_fixture import plan_fixture

from srv.execution.models import CaseExecutionRow
from srv.operations.models import AuditRow
from srv.persistence import attachment_storage
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.quality.models import DefectAttachmentRow, TestDefectRow as DefectRow


def _result(response):
    assert response.is_success, response.text
    return response.json()["data"]


async def test_manual_test_multiselect_filters_apply_before_paging(site):
    """Match any selected assignee and state inside the current workspace before counting."""
    web, _ = site
    assert (await setup(web)).is_success
    assert (await login(web)).is_success
    scope = await workspace(web)
    other = await workspace(web, "other")
    first_email = "first-assignee@example.com"
    first = await new_member(web, scope, first_email, "EDITOR")
    second = await new_member(web, scope, "second-assignee@example.com", "EDITOR")
    path = f"/api/v1/workspaces/{scope}/manual-tests"

    async def make_test(title, assignee=None):
        assignment = {
            "requestId": str(uuid4()),
            "title": f"Filter proof {title}",
            "steps": [{"instruction": "Observe the page", "expected": "The page is available"}],
        }
        if assignee:
            assignment["assigneeId"] = assignee
        return _result(await web.post(path, json=assignment))

    await make_test("different assignee")
    allowed_first = await make_test("first selected assignee", first)
    allowed_second = await make_test("second selected assignee", second)
    excluded = await make_test("excluded state", first)
    async with client(web, first_email) as tester:
        target = f"{path}/{excluded['id']}"
        finished = _result(
            await tester.put(
                target + "/steps/1",
                json={
                    "revision": excluded["revision"],
                    "outcome": "FAILED",
                    "observation": "Unavailable",
                },
            )
        )
        _result(await tester.post(target + "/complete", json={"revision": finished["revision"]}))
        target = f"{path}/{allowed_first['id']}"
        started = _result(
            await tester.put(
                target + "/steps/1",
                json={
                    "revision": allowed_first["revision"],
                    "outcome": "PASSED",
                    "observation": "",
                },
            )
        )
        assert started["state"] == "IN_PROGRESS"

    created_day = allowed_first["createdAt"][:10]
    filters = {
        "assigneeIds": f"{first.upper()},{second}",
        "states": "PENDING,IN_PROGRESS",
        "from": created_day,
        "to": created_day,
        "q": "filter proof",
        "size": 1,
    }
    for number, expected in ((1, allowed_second["id"]), (2, allowed_first["id"])):
        result = _result(await web.get(path, params={**filters, "page": number}))
        assert result["total"] == result["totalPages"] == 2
        assert [item["id"] for item in result["items"]] == [expected]
    assert _result(await web.get(path.replace(scope, other), params=filters))["total"] == 0
    for invalid in (
        {"assigneeId": first},
        {"state": "PENDING"},
        {"assigneeIds": f"{first},bad"},
        {"assigneeIds": ",".join([first] * 101)},
        {"states": "PENDING,UNKNOWN"},
    ):
        assert (await web.get(path, params={**filters, **invalid})).status_code == 400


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
    manual_date = original["createdAt"][:10]
    manual_filters = {
        "assigneeId": original["assigneeId"],
        "state": "PENDING",
        "from": manual_date,
        "to": manual_date,
        "size": 1,
    }
    listed = _result(await web.get(manual, params=manual_filters))
    assert listed["total"] == 1
    assert listed["items"][0]["stepCount"] == len(original["steps"])
    assert (
        _result(await web.get(manual, params={**manual_filters, "state": "FAILED"}))["total"] == 0
    )
    assert (
        _result(await web.get(manual, params={**manual_filters, "assigneeId": str(uuid4())}))[
            "total"
        ]
        == 0
    )
    for condition in ({"state": "UNKNOWN"}, {"assigneeId": "invalid"}, {"from": "2026-02-30"}):
        assert (await web.get(manual, params={**manual_filters, **condition})).status_code == 400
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


@pytest.mark.parametrize("site", ["FILE", "S3"], indirect=True)
async def test_defect_attachment_limits_replay_and_scope(site, monkeypatch):
    """Store original bytes atomically and keep rejected direct submissions out of domain state and audit."""
    web, db = site
    assert (await setup(web)).is_success
    assert (await login(web)).is_success
    scope = await workspace(web)
    other = await workspace(web, "independent")
    root = f"/api/v1/workspaces/{scope}"
    manual = _result(
        await web.post(
            root + "/manual-tests",
            json={
                "requestId": str(uuid4()),
                "title": "Defect attachment source",
                "steps": [{"instruction": "Observe evidence", "expected": "Record the result"}],
            },
        )
    )
    test_url = f"{root}/manual-tests/{manual['id']}"
    step = _result(
        await web.put(
            test_url + "/steps/1",
            json={
                "revision": manual["revision"],
                "outcome": "FAILED",
                "observation": "Recorded evidence",
            },
        )
    )
    _result(await web.post(test_url + "/complete", json={"revision": step["revision"]}))
    defect_url = root + "/test-defects"
    attachment = {
        "name": "observations.txt",
        "dataBase64": b64encode(b"Recorded evidence").decode(),
    }
    intent = {
        "requestId": str(uuid4()),
        "title": "Defect with evidence",
        "description": "Reproduced in manual verification",
        "manualExecutionId": manual["id"],
    }
    alias = orm_alias(db.settings)
    for invalid in (
        [attachment] * 11,
        [{**attachment, "name": "../observations.txt"}],
        [{**attachment, "dataBase64": "!bad!!"}],
        [{**attachment, "dataBase64": b64encode(b"a" * (10 * 1024 * 1024 + 1)).decode()}],
    ):
        response = await web.post(defect_url, json={**intent, "attachments": invalid})
        assert response.status_code in {400, 422}, response.text[:512]
    assert await DefectRow.objects.using(alias).filter(workspace_id=scope).acount() == 0
    assert await DefectAttachmentRow.objects.using(alias).acount() == 0
    assert await AuditRow.objects.using(alias).filter(action="test_defect.created").acount() == 0
    request_body = {**intent, "attachments": [attachment]}
    if db.settings.attachment_backend == "S3":

        def outage(*_args):
            raise OSError("Test storage is offline")

        with monkeypatch.context() as patch:
            patch.setattr(attachment_storage, "_client", outage)
            defect = _result(await web.post(defect_url, json=request_body))
            identifier = defect["attachments"][0]["id"]
            pending = await DefectAttachmentRow.objects.using(alias).aget(business_id=identifier)
            assert pending.storage_backend == "PENDING"
            download = f"{defect_url}/{defect['id']}/attachments/{identifier}"
            assert (await web.get(download)).content == b"Recorded evidence"
        await run_orm_connection(
            alias,
            lambda: attachment_storage.publish_pending(
                alias, db.settings, DefectAttachmentRow, pending.pk
            ),
        )
    else:
        defect = _result(await web.post(defect_url, json=request_body))
    assert _result(await web.post(defect_url, json=request_body)) == defect
    response = await web.post(
        defect_url, json={**intent, "attachments": [{**attachment, "name": "other.txt"}]}
    )
    assert response.status_code == 409
    metadata = defect["attachments"][0]
    assert metadata == {"id": metadata["id"], "name": attachment["name"], "sizeBytes": 17}
    stored = await DefectAttachmentRow.objects.using(alias).aget(business_id=metadata["id"])
    if db.settings.attachment_backend == "S3":
        assert stored.storage_backend == "S3" and not stored.payload
        assert stored.bucket == db.settings.artifact_s3_bucket
        assert stored.object_key == f"attachments/{scope}/defect/{metadata['id']}"
    else:
        assert stored.storage_backend == "DB" and bytes(stored.payload) == b"Recorded evidence"
        assert stored.bucket == stored.object_key == ""
    detail = f"{defect_url}/{defect['id']}"
    assert _result(await web.get(detail))["attachments"] == [metadata]
    assert "attachments" not in _result(await web.get(defect_url))["items"][0]
    download = f"{detail}/attachments/{metadata['id']}"
    result = await web.get(download)
    assert result.content == b"Recorded evidence"
    assert result.headers["cache-control"] == "private, no-store"
    assert result.headers["content-disposition"] == 'attachment; filename="observations.txt"'
    assert (await web.get(download.replace(scope, other))).status_code == 404
    maximum = b"\x00\xff" * (5 * 1024 * 1024)
    batch = [
        {"name": "maximum.bin", "dataBase64": b64encode(maximum).decode()},
        *[attachment for _ in range(9)],
    ]
    second = _result(
        await web.post(defect_url, json={**intent, "requestId": str(uuid4()), "attachments": batch})
    )
    large = second["attachments"][0]
    assert len(second["attachments"]) == 10 and large["sizeBytes"] == len(maximum)
    assert (
        await web.get(f"{defect_url}/{second['id']}/attachments/{large['id']}")
    ).content == maximum
    assert (await web.get(download.replace(defect["id"], second["id"]))).status_code == 404
    assert await DefectAttachmentRow.objects.using(alias).acount() == 11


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
