"""使用员工授权和实际 HTTP 路由查询执行计划、设备和运行报告，核对分页、授权与结果字段范围。"""

from contextlib import asynccontextmanager
from datetime import timedelta
from hashlib import sha256
from uuid import uuid4

import httpx

import test_employee_oauth_http
from test_workspace import client, new_member, workspace

from veriq_server.contracts import canonical_bytes
from veriq_server.db import (
    Artifact,
    Attempt,
    AttemptEvent,
    CaseExecution,
    ExecutionPlan,
    Job,
    Run,
    Runtime,
    RuntimeBinding,
)
from veriq_server.mcp_api.http import create_mcp_app
from veriq_server.mcp_api.reports import _case_view
from veriq_server.service import now, stamp
from veriq_server.settings import Settings

oauth_fixture = test_employee_oauth_http.oauth_fixture


@asynccontextmanager
async def mcp_queries(
    web, db, deployment, user_id, *, manifest_dir=None, token=None, compiler_settings=None
):
    """以真实员工令牌启动 MCP 应用并交出工具调用入口，支持指定清单目录和跨实例复用同一令牌。"""
    deployment.configuration.subjects["member"] = user_id
    endpoint = "http://127.0.0.1:18891/mcp"
    oauth = deployment.configuration.model_dump()
    oauth.update(audience=endpoint, client_id="test-mcp")
    settings = Settings(
        database_url=db.engine.url.render_as_string(hide_password=False),
        public_url=str(web.base_url),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        mcp={"resource_url": endpoint, "oauth": oauth, "tool_manifest_dir": manifest_dir},
        **(compiler_settings or {}),
    )
    token = token or deployment.issue(aud=endpoint, client_id="test-mcp", sub="member")
    app = create_mcp_app(settings, db)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/json, text/event-stream",
            },
        ) as mcp,
    ):

        async def call(tool_name=None, *, expected_status=200, **args):
            message = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
            if tool_name is not None:
                message.update(method="tools/call", params={"name": tool_name, "arguments": args})
            response = await mcp.post(endpoint, json=message)
            assert response.status_code == expected_status, response.text
            if expected_status != 200:
                return response.json()
            result = response.json()["result"]
            if tool_name is None:
                return result["tools"]
            assert "structuredContent" in result, result
            return result["structuredContent"]

        yield call


async def test_plan_and_runtime_queries_share_rest_visibility(oauth_deployment, site):
    """用同一普通成员身份比较 REST 与 MCP 的计划和运行设备可见性，验证分页及工作区归属。"""
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    chosen = await workspace(web, "execution")
    other = await workspace(web, "private")
    member_id = await new_member(web, chosen)
    plan_ids = sorted(str(uuid4()) for _ in range(4))
    runtime_ids = [str(uuid4()) for _ in range(4)]
    selection = {
        "suiteVersionId": str(uuid4()),
        "environmentVersionId": str(uuid4()),
        "roleKeys": ["customer"],
        "browsers": ["chromium"],
        "runtimeIds": runtime_ids[:1],
        "overlapPolicy": "QUEUE",
        "maxCaseRetries": 0,
        "variables": {"hidden": "private-plan-variable"},
    }
    async with db.sessions.begin() as session:
        for index, plan_id in enumerate(plan_ids):
            session.add(
                ExecutionPlan(
                    id=plan_id,
                    workspace_id=other if index == 3 else chosen,
                    name="Orders",
                    archived=index == 2,
                    selection=selection,
                    created_by=owner["id"],
                    created_at=now(),
                )
            )
        for index, runtime_id in enumerate(runtime_ids):
            session.add(
                Runtime(
                    id=runtime_id,
                    owner_user_id=owner["id"],
                    name="Browser",
                    location="CONNECTED_LOCAL",
                    trust_status="USER_REGISTERED",
                    capabilities={"browsers": ["chromium"], "privateField": "private-runtime"},
                    created_at=now(),
                    last_seen_at=now() if index != 1 else None,
                )
            )
        await session.flush()
        for index, runtime_id in enumerate(runtime_ids):
            session.add(
                RuntimeBinding(
                    runtime_id=runtime_id,
                    workspace_id=other if index == 3 else chosen,
                    shared_with_workspace=index != 2,
                )
            )

    async with mcp_queries(web, db, oauth_deployment, member_id) as call:
        params = {"name": "Orders", "archived": False, "size": 1}
        plans = await call("list_execution_plans", workspaceId=chosen, **params)
        devices = await call("list_runtimes", workspaceId=chosen, excludeStatus="OFFLINE")
        async with client(web, "member@example.com") as member:
            rest_plans = await member.get(
                f"/api/v1/workspaces/{chosen}/execution-plans",
                params={**params, "archived": "false"},
            )
            rest_runtimes = await member.get(
                f"/api/v1/workspaces/{chosen}/runtimes", params={"excludeStatus": "OFFLINE"}
            )
        assert rest_plans.status_code == rest_runtimes.status_code == 200
        assert plans["data"]["total"] == rest_plans.json()["data"]["total"] == 2
        assert plans["data"]["items"][0]["planId"] == plan_ids[0]
        assert "private-plan-variable" not in str(plans)
        plan = await call("get_execution_plan", workspaceId=chosen, planId=plan_ids[2])
        assert plan["data"] == {
            "planId": plan_ids[2],
            "name": "Orders",
            "revision": 1,
            "archived": True,
            **{key: value for key, value in selection.items() if key != "variables"},
        }
        unbound = await call("get_execution_plan", workspaceId=chosen, planId=plan_ids[-1])
        assert unbound["error"]["code"] == "PLAN_NOT_FOUND"
        assert devices["data"]["total"] == rest_runtimes.json()["data"]["total"] == 1
        assert devices["data"]["items"] == [
            {
                "id": runtime_ids[0],
                "name": "Browser",
                "location": "CONNECTED_LOCAL",
                "status": "ONLINE",
                "browsers": ["chromium"],
                "allowCredentialDelivery": False,
            }
        ]


async def test_run_queries_use_authoritative_results(oauth_deployment, site):
    """将执行详情和工件写入专用库，再通过 MCP 对照运行结果、断言、分页以及元数据过期边界。"""
    web, db = site
    _, owner = await test_employee_oauth_http.authorize(web, oauth_deployment)
    chosen = await workspace(web, "reports")
    other = await workspace(web, "private")
    member_id = await new_member(web, chosen)
    created = now()
    first, second, third, latest = sorted(str(uuid4()) for _ in range(4))
    runt, attempt_id, passed_id, failed_id, case_version_id, job_id = (
        str(uuid4()) for _ in range(6)
    )
    private = "synthetic-private-report-content"

    async with db.sessions.begin() as session:

        def artifact(document, workspace_id=chosen):
            content = canonical_bytes(document)
            digest = sha256(content).hexdigest()
            session.add(
                Artifact(
                    workspace_id=workspace_id,
                    sha256=digest,
                    content=content,
                    media_type="application/json",
                    size_bytes=len(content),
                )
            )
            return {"sha256": digest, "sizeBytes": len(content)}

        snapshot = artifact({"environment": {"baseURL": "https://" + private}})["sha256"]
        foreign_snapshot = artifact({}, other)["sha256"]
        assertion = {
            "id": "assert-one",
            "sourceId": "assert-one",
            "sourcePath": private,
            "type": "TEXT",
            "operator": "EQ",
            "expectedSource": private,
            "severity": "BLOCK",
        }
        steps = [
            {
                "id": f"step-{i}",
                "sourceId": f"step-{i}",
                "sourcePath": private,
                "action": "CLICK",
                "order": i,
                "assertions": [assertion],
                "observers": [],
            }
            for i in range(2)
        ]
        display = artifact(
            {
                "schemaVersion": "1.0",
                "cases": [
                    {
                        "caseVersionId": case_version_id,
                        "caseKey": "orders",
                        "title": private,
                        "steps": steps,
                    }
                ],
            }
        )
        expected = artifact({"cases": [{"caseVersionId": case_version_id, "steps": steps}]})
        bundle = artifact(
            {
                "files": [
                    {"path": "metadata/report-display.json", **display},
                    {"path": "metadata/expected-plans.json", **expected},
                ]
            }
        )
        manifest = artifact(
            {
                "compiledBundleSha256": bundle["sha256"],
                "caseVersionId": case_version_id,
            }
        )["sha256"]
        session.add(
            Runtime(
                id=runt,
                owner_user_id=owner["id"],
                name="test",
                location="CONNECTED_LOCAL",
                trust_status="USER_REGISTERED",
                capabilities={},
                created_at=created,
            )
        )
        await session.flush()
        session.add(RuntimeBinding(runtime_id=runt, workspace_id=chosen))
        for run_id, ws, outcome, time in (
            (first, chosen, "FAILED", created - timedelta(seconds=1)),
            (second, chosen, "PASSED", created),
            (third, other, "FAILED", created),
            (latest, chosen, "FAILED", created),
        ):
            session.add(
                Run(
                    id=run_id,
                    workspace_id=ws,
                    created_by=owner["id"],
                    idempotency_key=run_id,
                    request_hash="a" * 64,
                    trigger_kind="MANUAL",
                    source="CONNECTED_LOCAL",
                    state="FINISHED",
                    outcome=outcome,
                    snapshot_hash=snapshot if ws == chosen else foreign_snapshot,
                    created_at=time,
                )
            )
        await session.flush()
        for case_id, outcome, variant in ((passed_id, "PASSED", "a"), (failed_id, "FAILED", "b")):
            session.add(
                CaseExecution(
                    id=case_id,
                    workspace_id=chosen,
                    run_id=latest,
                    case_version_id=case_version_id,
                    candidate_version_id=case_version_id,
                    source_snapshot_hash=snapshot,
                    variant_key=variant * 64,
                    provenance={},
                    state="FINISHED",
                    outcome=outcome,
                )
            )
        await session.flush()
        session.add(
            Job(
                id=job_id,
                workspace_id=chosen,
                kind="TEST",
                subject_id=failed_id,
                run_id=latest,
                case_execution_id=failed_id,
                snapshot_hash=snapshot,
                manifest_hash=manifest,
                required_capabilities={},
                state="FINISHED",
                outcome="FAILED",
                created_by=owner["id"],
                created_at=created,
            )
        )
        await session.flush()
        session.add(
            Attempt(
                id=attempt_id,
                workspace_id=chosen,
                job_id=job_id,
                runtime_id=runt,
                attempt_no=1,
                snapshot_hash=snapshot,
                manifest_hash=manifest,
                lease_token_hash="b" * 64,
                fencing_token=1,
                lease_expires_at=created,
                phase="FINISHED",
                outcome="FAILED",
                capacity_state="RELEASED",
                facts={"errorCode": "ASSERTION_FAILED", "business": private},
                finished_at=created,
                last_sequence=21,
                created_at=created,
            )
        )
        await session.flush()
        for sequence in range(1, 22):
            event = {
                "schemaVersion": "1.0",
                "attemptId": attempt_id,
                "sequence": sequence,
                "timestamp": stamp(created),
                **(
                    {"type": "LOG", "payload": {"message": private}}
                    if sequence <= 20
                    else {
                        "type": "ASSERTION_RESULT",
                        "stepId": "step-1",
                        "assertionId": "assert-one",
                        "payload": {
                            "status": "FAILED",
                            "severity": "BLOCK",
                            "durationMs": 2,
                            "expectedSource": "LITERAL",
                            "expected": private,
                            "actual": {"present": True, "value": private},
                        },
                    }
                ),
            }
            session.add(
                AttemptEvent(
                    workspace_id=chosen,
                    attempt_id=attempt_id,
                    sequence=sequence,
                    event_hash=sha256(canonical_bytes(event)).hexdigest(),
                    document=event,
                )
            )

    async with mcp_queries(web, db, oauth_deployment, member_id) as call:
        ws_args = {"workspaceId": chosen}
        report_args = {**ws_args, "runId": latest}
        attempt_args = {**report_args, "attemptId": attempt_id}
        page = await call("list_runs", **ws_args, outcome="FAILED", size=1)
        assert page["data"]["total"] == 2
        assert [item["runId"] for item in page["data"]["items"]] == [latest]
        tied = await call("list_runs", **ws_args, size=2)
        assert [item["runId"] for item in tied["data"]["items"]] == [latest, second]
        oldest = await call("list_runs", **ws_args, order="ID_ASC", size=1)
        assert [item["runId"] for item in oldest["data"]["items"]] == [first]
        rest_base = f"/api/v1/workspaces/{chosen}/runs"
        async with client(web, "member@example.com") as member:
            rest = await member.get(rest_base, params={"outcome": "FAILED"})
            assert rest.status_code == 200, rest.text
            assert [r["id"] for r in rest.json()["data"]["items"]] == [first, latest]
            newest = await member.get(rest_base, params={"order": "CREATED_DESC", "size": 2})
            assert newest.status_code == 200, newest.text
            assert [item["id"] for item in newest.json()["data"]["items"]] == [latest, second]
            filtered = await member.get(
                rest_base + f"/{latest}/report/cases", params={"outcome": "FAILED", "size": 1}
            )
            rest_header = await member.get(rest_base + f"/{latest}/report/header")
            display = await member.get(rest_base + f"/{latest}/attempts/{attempt_id}/display")
            assert display.status_code == 200, display.text
            selected = display.json()["data"]
            assert selected["metadataStatus"] == "AVAILABLE"
            assert [step["id"] for step in selected["display"]["steps"]] == ["step-0", "step-1"]
            foreign_display = await member.get(
                rest_base + f"/{first}/attempts/{attempt_id}/display"
            )
            assert foreign_display.status_code == 404
        found = await call("get_run", **report_args)
        assert found["data"]["outcome"] == "FAILED"
        assert found["data"]["runId"] == latest
        assert found["data"]["reportUrl"].endswith(f"/reports?workspaceId={chosen}&runId={latest}")
        foreign = await call("get_run", **ws_args, runId=third)
        assert foreign["error"]["code"] == "RUN_NOT_FOUND"
        assert filtered.status_code == rest_header.status_code == 200
        cases = await call("list_run_cases", **report_args, outcome="FAILED", size=1)
        assert cases["data"]["total"] == filtered.json()["data"]["total"] == 1
        assert cases["data"]["items"] == [
            {
                "caseExecutionId": failed_id,
                "caseVersionId": case_version_id,
                "state": "FINISHED",
                "outcome": "FAILED",
                "attemptsTruncated": False,
                "attempts": [
                    {
                        "id": attempt_id,
                        "state": "FINISHED",
                        "outcome": "FAILED",
                        "errorCode": "ASSERTION_FAILED",
                    }
                ],
            }
        ]
        report = (await call("get_run_report", **report_args))["data"]
        assert report["finishedCaseCount"] == 2
        for gate in ("gateAtExecution", "gateNow"):
            assert report[gate] == rest_header.json()["data"][gate]
        assert f"/reports?workspaceId={chosen}&runId={latest}" in report["reportUrl"]
        first_page = (await call("get_run_attempt", **attempt_args))["data"]
        assert first_page["failureEvents"] == []
        assert first_page["hasMore"] and first_page["nextSequence"] == 20
        last_page = (await call("get_run_attempt", **attempt_args, after=20))["data"]
        assert last_page["failureEvents"] == [
            {
                "sequence": 21,
                "stepId": "step-1",
                "assertionId": "assert-one",
                "type": "ASSERTION_RESULT",
                "status": "FAILED",
                "severity": "BLOCK",
                "stepAction": "CLICK",
                "assertionType": "TEXT",
                "assertionOperator": "EQ",
            }
        ]
        assert not last_page["hasMore"] and last_page["nextSequence"] == 21
        assert last_page["metadataStatus"] == "AVAILABLE"
        assert private not in str(last_page)
        async with db.sessions.begin() as session:
            row = await session.get(Attempt, attempt_id)
            row.facts = {**row.facts, "metadataExpiredAt": stamp(created)}
        unrelated = await call("get_run_attempt", **ws_args, runId=first, attemptId=attempt_id)
        assert unrelated["error"]["code"] == "ATTEMPT_NOT_FOUND"
        for name, args in (
            ("get_run_report", report_args),
            ("list_run_cases", report_args),
            ("get_run_attempt", attempt_args),
        ):
            expired = await call(name, **args)
            assert expired["error"]["code"] == "REPORT_EXPIRED"


def test_case_projection_caps_attempt_history():
    """按时间顺序提交五次执行尝试，核对用例投影只返回最后三次尝试并省略只有内部诊断使用的错误字段。"""
    attempts = [
        {
            "id": str(uuid4()),
            "attemptNo": i,
            "phase": "FINISHED",
            "outcome": "FAILED",
            "facts": {"errorCode": "PRIVATE_IDENTIFIER_123"},
        }
        for i in range(1, 6)
    ]
    case = {
        "id": str(uuid4()),
        "caseVersionId": str(uuid4()),
        "state": "FINISHED",
        "outcome": "FAILED",
        "attempts": attempts,
    }
    result = _case_view(case)
    assert result["attemptsTruncated"] is True
    assert all("errorCode" not in row for row in result["attempts"])
    assert [row["id"] for row in result["attempts"]] == [row["id"] for row in attempts[-3:]]
