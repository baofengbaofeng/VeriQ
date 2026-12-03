"""Verify the identity, throttling, and transaction behavior of the production Runtime enrollment flow."""

from srv.devices.models import RuntimeRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias
from srv.workspaces.models import ServiceTokenRow
import asyncio

import httpx

from test_grants import CAPABILITIES, ready
from srv.core.problem import Problem


async def _legacy_called(*_args, **_kwargs):
    raise AssertionError("The enrollment request entered the old HTTP handler")


async def test_native_enrollment_uses_separate_machine_and_employee_credentials(site):
    """Native requests carry no browser anti-forgery token.

    Approval reads and writes still require an employee session and CSRF.
    """
    browser, db, workspace = await ready(site)
    uri = "/api/v1/runtime/enrollments"
    payload = {
        "name": "Native Runtime",
        "location": "CONNECTED_LOCAL",
        "capabilities": CAPABILITIES,
    }
    async with httpx.AsyncClient(base_url=browser.base_url) as device:
        origin = await device.post(uri, json=payload, headers={"Origin": "https://foreign.example"})
        assert origin.status_code == 403 and origin.json()["code"] == "ORIGIN_FORBIDDEN"
        start = await device.post(uri, json=payload)
        assert start.status_code == 201, start.text
        event = start.json()["data"]
        summary = await browser.post(uri + "/inspect", json={"userCode": event["userCode"]})
        assert summary.status_code == 200 and summary.json()["data"]["id"] == event["id"]
        assert event["deviceCode"] not in summary.text
        denied = await browser.post(
            uri + "/inspect", json={"userCode": event["userCode"]}, headers={"X-CSRF-Token": ""}
        )
        assert denied.status_code == 403 and denied.json()["code"] == "CSRF_FORBIDDEN"

        poll = uri + "/poll"
        assert (await device.post(poll, json={"deviceCode": event["userCode"]})).status_code == 401
        body = {"deviceCode": event["deviceCode"]}
        first = await device.post(poll, json=body)
        assert first.status_code == 409 and first.json()["code"] == "ENROLLMENT_PENDING"
        second = await device.post(poll, json=body)
        assert second.status_code == 429 and second.json()["code"] == "ENROLLMENT_SLOW_DOWN"
        approval = await browser.post(
            f"{uri}/{event['id']}/approve",
            json={
                "userCode": event["userCode"],
                "workspaceId": workspace,
                "private": True,
                "sharedWithUserIds": [],
            },
        )
        assert approval.status_code == 200, approval.text
        issued = await device.post(poll, json=body)
        assert issued.status_code == 200, issued.text
        runtime_id = issued.json()["data"]["runnerId"]
        assert runtime_id == approval.json()["data"]["id"]
        assert (await device.post(poll, json=body)).status_code == 401

    operation = await AuditRow.objects.using(orm_alias(db.settings)).aget(
        business_id=issued.headers["X-Request-Id"]
    )
    assert operation.action == "http.device.200.post.enrollment-poll"
    assert (operation.actor_id, operation.workspace_id) == (runtime_id, workspace)


async def test_native_service_enrollment_consumes_in_transaction_and_audits_service(
    site, monkeypatch
):
    """Under concurrency the service token is consumed only once.

    The current workspace is recorded with the authenticated service account.
    """
    browser, db, workspace = await ready(site)
    from srv.devices import enrollment_drf

    account_path = f"/api/v1/workspaces/{workspace}/service-accounts"
    created = await browser.post(account_path, json={"name": "Native deployer"})
    account = created.json()["data"]["id"]
    issued = await browser.post(
        account_path + f"/{account}/tokens", json={"purpose": "RUNTIME_ENROLLMENT"}
    )
    token_data = issued.json()["data"]

    def reject_credential_issuance(*_args, **_kwargs):
        raise Problem(503, "TEST_ISSUANCE_FAILURE", "Test credential issuance failed")

    async with httpx.AsyncClient(base_url=browser.base_url) as device:
        path = "/api/v1/runtime/enrollments/service"
        data = {
            "name": "Managed Runtime",
            "capabilities": CAPABILITIES,
            "sharedWithWorkspace": True,
        }
        headers = {"Authorization": f"Bearer {token_data['token']}"}
        with monkeypatch.context() as failed:
            failed.setattr(enrollment_drf, "issue_native_runtime_token", reject_credential_issuance)
            rejected = await device.post(path, json=data, headers=headers)
        assert rejected.status_code == 503 and rejected.json()["code"] == "TEST_ISSUANCE_FAILURE"
        alias = orm_alias(db.settings)
        stored = await ServiceTokenRow.objects.using(alias).aget(business_id=token_data["id"])
        assert not stored.has_consumed_at
        assert not await RuntimeRow.objects.using(alias).filter(name=data["name"]).aexists()
        assert (
            not await AuditRow.objects.using(alias)
            .filter(workspace_id=workspace, action="runtime.service_enrolled")
            .aexists()
        )

        responses = await asyncio.gather(
            *(device.post(path, json=data, headers=headers) for _ in range(2))
        )
    assert sorted(response.status_code for response in responses) == [201, 401]
    success = next(response for response in responses if response.status_code == 201)
    runtime_id = success.json()["data"]["runnerId"]
    audits = AuditRow.objects.using(orm_alias(db.settings))
    operation = await audits.aget(business_id=success.headers["X-Request-Id"])
    assert operation.action == "http.service.201.post.service-enroll"
    assert (operation.actor_id, operation.workspace_id) == (account, workspace)
    outcome = await audits.aget(target_id=runtime_id, action="runtime.service_enrolled")
    assert outcome.workspace_id == workspace
