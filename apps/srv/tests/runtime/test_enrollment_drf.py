"""验证生产 Runtime 登记流程的身份、节流与事务行为。"""

import asyncio

import httpx
from sqlalchemy import select

from test_grants import CAPABILITIES, ready
from veriq_server.db import AuditLog, Runtime, ServiceToken
from veriq_server.service import Problem


async def _legacy_called(*_args, **_kwargs):
    raise AssertionError("The enrollment request entered the old HTTP handler")


async def test_native_enrollment_uses_separate_machine_and_employee_credentials(site):
    """原生请求不带浏览器防伪令牌，审批读取和写入仍要求员工会话和 CSRF。"""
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

    async with db.sessions() as session:
        operation = await session.get(AuditLog, issued.headers["X-Request-Id"])
        assert operation is not None
        assert operation.action == "http.device.200.post.enrollment-poll"
        assert (operation.actor_id, operation.workspace_id) == (runtime_id, workspace)


async def test_native_service_enrollment_consumes_in_transaction_and_audits_service(
    site, monkeypatch
):
    """并发时服务令牌仅消费一次，并以已认证服务账号记录当前工作区。"""
    browser, db, workspace = await ready(site)
    from veriq_server import enrollment_drf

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
        async with db.sessions() as session:
            stored = await session.get(ServiceToken, token_data["id"])
            assert stored is not None and not stored.has_consumed_at
            assert await session.scalar(select(Runtime).where(Runtime.name == data["name"])) is None
            assert (
                await session.scalar(
                    select(AuditLog).where(
                        AuditLog.workspace_id == workspace,
                        AuditLog.action == "runtime.service_enrolled",
                    )
                )
                is None
            )

        responses = await asyncio.gather(
            *(device.post(path, json=data, headers=headers) for _ in range(2))
        )
    assert sorted(response.status_code for response in responses) == [201, 401]
    success = next(response for response in responses if response.status_code == 201)
    runtime_id = success.json()["data"]["runnerId"]
    async with db.sessions() as session:
        operation = await session.get(AuditLog, success.headers["X-Request-Id"])
        assert operation is not None
        assert operation.action == "http.service.201.post.service-enroll"
        assert (operation.actor_id, operation.workspace_id) == (account, workspace)
        outcome = await session.scalar(
            select(AuditLog).where(
                AuditLog.target_id == runtime_id, AuditLog.action == "runtime.service_enrolled"
            )
        )
        assert outcome is not None and outcome.workspace_id == workspace
