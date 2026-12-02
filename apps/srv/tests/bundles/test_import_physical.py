"""用真实浏览器、离线驱动和数据库串起导出与回传，覆盖套件矩阵、草稿及中断恢复，并核对在线执行记录。"""

import asyncio
from contextlib import suppress
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import time
from uuid import uuid4
import zipfile

import httpx
import pytest
from sqlalchemy import select
from tornado.httpserver import HTTPServer
from tornado.netutil import bind_sockets
from tornado.web import Application, RequestHandler

sys.path.insert(0, str(Path(__file__).parents[1] / "execution"))
from test_auth import setup, login
from test_workspace import workspace
from test_lease_mysql import auth, claim_body, device
from test_agent_mysql import server_compile_once
from veriq_server.bundles.issuer import Issuer
from veriq_server.db import Attempt, CaseExecution, Job, OfflineAttempt, ValidationReceipt
from veriq_server.control_limits import MAX_HTTP_BODY_BYTES


async def _online_authority(db, attempt_id, published_receipts):
    """记录实际在线认领及每份已发布资源的服务端编译作业和回执，离线导入结束后逐项核对这些持久记录。"""
    async with db.sessions() as session:
        attempts = (
            (await session.execute(select(*Attempt.__table__.columns).order_by(Attempt.id)))
            .mappings()
            .all()
        )
        assert [row["business_id"] for row in attempts] == [attempt_id]
        jobs = (
            (
                await session.execute(
                    select(*Job.__table__.columns)
                    .where(Job.has_server_compilation_id.is_(True))
                    .order_by(Job.id)
                )
            )
            .mappings()
            .all()
        )
        assert {row["business_id"] for row in jobs} == set(published_receipts)
        assert all(row["state"] == "FINISHED" and row["outcome"] == "PASSED" for row in jobs)
        receipts = (
            (
                await session.execute(
                    select(*ValidationReceipt.__table__.columns).order_by(ValidationReceipt.id)
                )
            )
            .mappings()
            .all()
        )
        assert {row["job_id"]: row["business_id"] for row in receipts} == published_receipts
        compilation_ids = {row["business_id"]: row["server_compilation_id"] for row in jobs}
        assert all(
            row["server_compilation_id"] == compilation_ids[row["job_id"]]
            and row["has_runtime_id"] is False
            and row["runtime_id"] == ""
            and row["has_attempt_id"] is False
            and row["attempt_id"] == ""
            for row in receipts
        )
        records = [dict(row) for row in [*attempts, *jobs, *receipts]]
        return sha256(json.dumps(records, default=str, sort_keys=True).encode()).hexdigest()


@pytest.fixture(name="control_server")
def _control_server(monkeypatch):
    """拦截服务器注册套接字的时机以保存控制面服务器实例，供离线执行阶段主动断开站点而保留业务应用。"""
    captured = []
    original = HTTPServer.add_sockets

    def capture(server, sockets):
        """依据绑定端口识别控制面服务器并保存引用，再交由原方法注册全部套接字，使业务站点照常接收请求。"""
        if any(
            socket.getsockname()[1] == int(os.environ.get("VERIQ_TEST_HTTP_PORT", "18889"))
            for socket in sockets
        ):
            captured.append(server)
        return original(server, sockets)

    monkeypatch.setattr(HTTPServer, "add_sockets", capture)
    return captured


@pytest.fixture(name="physical_site")
async def _physical_site(control_server, site):
    """将站点客户端、数据库和捕获的控制面服务器交给同一用例，使其能在本地执行期间切断控制面连接。"""
    yield (*site, control_server[0])


@pytest.mark.parametrize("scenario", ["single", "matrix", "draft_suite", "recovery_download"])
async def test_actual_offline_browser_result_uploads_to_enrolled_mysql_import(
    physical_site, tmp_path, scenario
):
    """导出签名包后实际离线执行并回传报告，核对原始制品摘要、非官方门禁和在线尝试及编译回执的持久状态。"""
    c, db, control = physical_site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}"
    secret = "synthetic-offline-composition-credential"
    observed = {"identity": 0, "page": 0}
    blocked, release_business = asyncio.Event(), asyncio.Event()
    download_bytes = b"actual crash-surviving offline download"

    class Business(RequestHandler):
        """在独立回环端口提供身份查询、业务页面和下载响应，使控制面停止服务后离线浏览器仍可执行业务操作。"""

        async def get(self, path):
            """核对身份请求的令牌并统计访问，另提供固定下载字节和可阻塞请求，以便在执行中断后核对恢复结果。"""
            if path == "identity":
                assert self.request.headers.get("Authorization") == "Bearer " + secret
                observed["identity"] += 1
                self.finish({"id": "reader"})
            elif path == "download":
                self.set_header("Content-Type", "application/octet-stream")
                self.set_header("Content-Disposition", 'attachment; filename="actual.bin"')
                self.finish(download_bytes)
            elif path == "hold":
                blocked.set()
                await release_business.wait()
                self.finish("released")
            else:
                observed["page"] += 1
                self.finish(
                    (
                        "<div veriq-id='text'>Visible offline business</div><a veriq-id='download' download "
                        "href='/download'>Download</a>"
                    )
                )

    sockets = bind_sockets(0, "127.0.0.1")
    business = HTTPServer(Application([(r"/(.*)", Business)]))
    business.add_sockets(sockets)
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    process = await asyncio.create_subprocess_exec(
        "node",
        "apps/web/tests/prepare-editor-agent.mjs",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, errors = await process.communicate()
    assert process.returncode == 0, errors.decode()
    release = Path(".superpowers/cache/t11/release").resolve()
    config = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    approved = Path(config["approved_engine_inventory_path"])
    previous = approved.read_bytes() if approved.exists() else None
    profile = Path(tempfile.mkdtemp(prefix="vq15-compose-", dir="/tmp")).resolve(strict=True)
    replacement = None
    try:
        approved.write_bytes((release / "inventory.json").read_bytes())
        credential = await device(c, ws)
        runtime = base + f"/runtimes/{credential['runnerId']}"
        assert (
            await c.put(
                runtime + "/grants",
                json={"workspaceId": ws, "userIds": [], "sharedWithWorkspace": True},
            )
        ).status_code == 200
        assert (
            await c.put(
                runtime + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": True}
            )
        ).status_code == 200
        assert (
            await c.put(runtime + "/credential-delivery", json={"allowCredentialDelivery": True})
        ).status_code == 200
        (profile / "device.json").write_text(
            json.dumps({"server": str(c.base_url).rstrip("/"), **credential})
        )
        os.chmod(profile / "device.json", 0o600)

        published_receipts = {}

        async def publish(kind, key, document, draft=False):
            """提交待验证资源，草稿场景返回排队的作业标识，发布场景则运行服务端编译并用实际取得的回执发布。"""
            response = await c.post(
                base + "/resources",
                json={
                    "kind": kind,
                    "key": key,
                    "name": key,
                    "content": {"kind": kind, "document": document},
                },
            )
            assert response.status_code == 201, response.text
            resource = base + "/resources/" + response.json()["data"]["id"]
            preview = (await c.get(resource + "/validation-preview")).json()["data"]
            queued = await c.post(
                resource + "/validate",
                json={"revision": preview["revision"], "sourceHash": preview["sourceHash"]},
            )
            assert queued.status_code == 202, queued.text
            job = base + "/jobs/" + queued.json()["data"]["id"]
            if draft:
                return queued.json()["data"]["id"]
            await server_compile_once(db, release)
            status = (await c.get(job)).json()["data"]
            assert status["outcome"] == "PASSED", status
            receipt = (await c.get(job + "/validation-receipt")).json()["data"]
            published_receipts[queued.json()["data"]["id"]] = receipt["id"]
            published = await c.post(
                resource + "/publish",
                json={"revision": preview["revision"], "validationReceiptId": receipt["id"]},
            )
            assert published.status_code == 201, published.text
            return published.json()["data"]["id"]

        catalog = await publish(
            "ELEMENT_CATALOG",
            "catalog",
            {
                "schemaVersion": "1.0",
                "elements": [
                    {"key": key, "locator": {"by": "veriqId", "value": key}}
                    for key in ["text", "download"]
                ],
            },
        )
        pin = (
            await c.post(
                base + "/credentials",
                json={
                    "secretRef": "business",
                    "value": {"token": secret},
                    "allowedIdentityIds": ["reader"],
                },
            )
        ).json()["data"]["versionId"]
        adapter = (
            await c.post(
                base + "/auth-adapters",
                json={
                    "configuration": {
                        "kind": "HTTP_BEARER",
                        "identityPath": "/identity",
                        "identityPointer": "/id",
                    }
                },
            )
        ).json()["data"]["versionId"]
        environment = await publish(
            "ENVIRONMENT",
            "environment",
            {
                "schemaVersion": "1.0",
                "baseURL": origin,
                "apiBaseURL": origin,
                "allowedOrigins": [origin],
                "locale": "en",
                "timezone": "UTC",
                "roles": [
                    {
                        "roleKey": role_key,
                        "authAdapterVersionId": adapter,
                        "secretRef": "business",
                        "secretVersionId": pin,
                        "allowedIdentityIds": ["reader"],
                    }
                    for role_key in ["reader", "auditor"]
                ],
            },
        )
        case = await publish(
            "CASE",
            "case",
            {
                "schemaVersion": "1.0",
                "caseKey": "visible",
                "title": "Visible",
                "kind": "READ",
                "roleKey": "reader",
                "catalogVersionId": catalog,
                "steps": [
                    {
                        "id": "open",
                        "action": "goto",
                        "path": "/",
                        "afterAssertions": [
                            {
                                "id": "visible",
                                "type": "ui",
                                "operator": "textContains",
                                "target": "text",
                                "expected": "Visible",
                                "severity": "BLOCK",
                                "expectedSource": "REQ-visible",
                            }
                        ],
                    },
                    *(
                        [
                            {
                                "id": "download",
                                "action": "click",
                                "target": "download",
                                "observers": [{"id": "file", "kind": "download"}],
                            },
                            {"id": "hold", "action": "goto", "path": "/hold"},
                        ]
                        if scenario == "recovery_download"
                        else []
                    ),
                ],
            },
        )
        selection = {"caseVersionIds": [case]}
        if scenario in {"matrix", "draft_suite"}:
            dataset = await publish(
                "DATASET",
                "rows",
                {
                    "schemaVersion": "1.0",
                    "columns": {"name": "string"},
                    "rows": [{"key": key, "values": {"name": key}} for key in ["one", "two"]],
                },
            )
            suite = await publish(
                "SUITE",
                "suite",
                {
                    "schemaVersion": "1.0",
                    "cases": [
                        {
                            "versionId": case,
                            "datasetVersionId": dataset,
                            "roleKeys": ["auditor"],
                            "browsers": ["chromium"],
                        }
                    ],
                },
                draft=scenario == "draft_suite",
            )
            selection = {
                "draftValidationJobId" if scenario == "draft_suite" else "suiteVersionId": suite
            }
        export_started = time.monotonic()
        exported = await c.post(
            base + "/bundles",
            json={
                **selection,
                "environmentVersionId": environment,
                "validationStatus": (
                    "UNVALIDATED_DEBUG" if scenario == "draft_suite" else "VALIDATED"
                ),
            },
            headers={"Idempotency-Key": str(uuid4())},
            timeout=60,
        )
        assert exported.status_code == 201, exported.text
        bundle = exported.json()["data"]
        export_elapsed = time.monotonic() - export_started
        # 从独立的签发器文件读取公钥作为操作员输入，使制品签名验证的信任来源独立于下载归档和路由元数据。
        issuer = Issuer(tmp_path / "issuer" / "keys.json").public()
        (profile / "integration-input.json").write_text(
            json.dumps(
                {
                    "issuer": issuer,
                    "bundleId": bundle["id"],
                    "secretVersionId": pin,
                    "secret": secret,
                    "scenario": scenario,
                }
            )
        )
        os.chmod(profile / "integration-input.json", 0o600)

        async def host(phase, kill_when_blocked=False):
            """以独立进程运行离线驱动的指定阶段，恢复场景在业务请求阻塞时终止进程，正常退出则核对标准输出为空。"""
            process = await asyncio.create_subprocess_exec(
                "node",
                "--import",
                "tsx",
                "tests/offline-import-driver.ts",
                phase,
                str(profile),
                str(release),
                cwd="apps/runtime",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            completion = asyncio.create_task(process.communicate())
            # 矩阵执行会重复启动受控浏览器；回传阶段为每个变体上传两次制品以验证幂等。
            timeout = {"prepare": 120, "upload": 420}.get(phase, 300)
            try:
                if kill_when_blocked:
                    await asyncio.wait_for(blocked.wait(), timeout)
                    process.kill()
                    await completion
                    return
                stdout, stderr = await asyncio.wait_for(asyncio.shield(completion), timeout)
            except BaseException as error:
                if process.returncode is None:
                    with suppress(ProcessLookupError):
                        process.terminate()
                    try:
                        await asyncio.wait_for(asyncio.shield(completion), 5)
                    except TimeoutError:
                        with suppress(ProcessLookupError):
                            process.kill()
                await completion
                if isinstance(error, TimeoutError):
                    raise TimeoutError(
                        f"Offline host phase {phase} exceeded {timeout} seconds"
                    ) from error
                raise
            assert process.returncode == 0, stderr.decode()
            assert not stdout, "Driver must not print credentials or raw evidence"

        assert len(published_receipts) == {"matrix": 5, "draft_suite": 4}.get(scenario, 3)
        online = await c.post(
            base + "/runs",
            headers={"Idempotency-Key": str(uuid4())},
            json={
                "caseVersionIds": [case],
                "environmentVersionId": environment,
                "roleKeys": ["reader"],
                "browsers": ["chromium"],
                "runtimeIds": [credential["runnerId"]],
                "maxRetries": 0,
            },
        )
        assert online.status_code == 202, online.text
        claimed = await c.post(
            "/api/v1/runtime/jobs/claim", headers=auth(credential), json=claim_body(credential)
        )
        assert claimed.status_code == 200, claimed.text
        attempt_id = claimed.json()["data"]["attemptId"]
        cancelled = await c.post(
            base + "/runs/" + online.json()["data"]["id"] + "/cancel",
            json={"reason": "Preserve online authority for offline import comparison"},
        )
        assert cancelled.status_code == 200, cancelled.text
        before = await _online_authority(db, attempt_id, published_receipts)
        await host("prepare")
        archive_bytes = (profile / "bundle.zip").read_bytes()
        print(
            json.dumps(
                {
                    "scenario": scenario,
                    "exportSeconds": round(export_elapsed, 3),
                    "archiveBytes": len(archive_bytes),
                }
            )
        )
        archive = zipfile.ZipFile(io.BytesIO(archive_bytes))
        source = archive.read(
            "draft/source.json"
            if scenario == "draft_suite"
            else f"provenance/{suite if scenario == 'matrix' else case}/source.json"
        )
        control.stop()
        await control.close_all_connections()
        async with httpx.AsyncClient(timeout=2) as disconnected:
            with pytest.raises(httpx.ConnectError):
                await disconnected.get(c.base_url.join("/api/v1/setup"))
        await host(
            "execute_prefix" if scenario == "matrix" else "execute",
            kill_when_blocked=scenario == "recovery_download",
        )
        if scenario == "recovery_download":
            await host("recover")
        assert observed["identity"] > 0 and observed["page"] > 0
        local = json.loads((profile / "local-result.json").read_text())
        assert secret not in json.dumps(local)
        assert local["manifestSha256"] == bundle["manifestSha256"]
        assert (
            local["attempts"][0]["execution"]["assetSourceHash"] == json.loads(source)["sourceHash"]
        )
        replacement = HTTPServer(control.request_callback, max_body_size=MAX_HTTP_BODY_BYTES)
        replacement.listen(c.base_url.port, "127.0.0.1")
        if scenario == "recovery_download" and sys.platform == "darwin":
            # 宿主硬崩溃缺少原生停止证明时，下载仅保留在私有工作目录。
            attempt = local["attempts"][0]
            downloads = profile / "offline" / "work" / attempt["attemptId"] / "downloads"
            (retained,) = downloads.glob("*.bin")
            assert stat.S_IMODE(retained.lstat().st_mode) == 0o600
            assert retained.read_bytes() == download_bytes
            assert (await c.get("/api/v1/setup")).status_code == 200
            await host("upload")
            assert not (profile / "import-receipt.json").exists()
            assert await _online_authority(db, attempt_id, published_receipts) == before
            return
        await host("upload")
        receipt = json.loads((profile / "import-receipt.json").read_text())
        report_response = await c.get(base + f"/runs/{receipt['runId']}/report")
        assert report_response.status_code == 200, report_response.text
        report = report_response.json()["data"]
        assert report["run"]["source"] == "OFFLINE_IMPORT"
        expected_outcome = "PASSED" if scenario == "single" else "INCOMPLETE"
        assert report["run"]["outcome"] == expected_outcome, report
        if scenario == "matrix":
            assert report["statistics"]["caseCount"] == 2
            assert sum(not case["attempts"] for case in report["cases"]) == 1
        assert not report["gateAtExecution"]["passed"] and not report["gateNow"]["passed"]
        remote_attempt = next(
            case["attempts"][0]["id"]
            for case in report["cases"]
            if case["attempts"]
            and case["provenance"]["selection"]["variantKey"] == local["attempts"][0]["variantKey"]
        )
        events = (
            await c.get(base + f"/attempts/{remote_attempt}/history", params={"after": 0})
        ).json()["data"]["items"]
        assert [event["type"] for event in events] == [
            event["type"] for event in local["attempts"][0]["events"]
        ]
        files = (await c.get(base + f"/attempts/{remote_attempt}/artifacts")).json()["data"][
            "items"
        ]
        artifact_kind = "DOWNLOAD" if scenario == "recovery_download" else "TRACE"
        trace = next(file for file in files if file["kind"] == artifact_kind)
        original_trace = next(
            file for file in local["attempts"][0]["artifacts"] if file["kind"] == artifact_kind
        )
        raw = await c.get(base + f"/attempts/{remote_attempt}/artifacts/{trace['id']}")
        assert raw.status_code == 200, raw.text[:100]
        assert sha256(raw.content).hexdigest() == original_trace["sha256"] == trace["sha256"]
        if scenario == "recovery_download":
            assert raw.content == b"actual crash-surviving offline download"
        async with db.sessions() as session:
            imported = await session.get(OfflineAttempt, remote_attempt)
            assert imported.document == local["attempts"][0]
            execution = await session.get(CaseExecution, imported.case_execution_id)
            assert execution.source_snapshot_hash == sha256(source).hexdigest()
            assert execution.variant_key == local["attempts"][0]["variantKey"]
            assert execution.published_case_version_id == case
            assert execution.candidate_version_id is None
            assert (
                execution.provenance["compilation"]["publishedDependencySourceSha256"]
                == sha256(archive.read(f"provenance/{case}/source.json")).hexdigest()
            )
            assert (
                execution.provenance["compilation"]["publishedDependencyReceiptSha256"]
                == sha256(archive.read(f"provenance/{case}/receipt.json")).hexdigest()
            )
        if scenario == "matrix":
            legacy = json.loads(json.dumps(local))
            legacy["localRunId"] = str(uuid4())
            for attempt in legacy["attempts"]:
                attempt.pop("execution")
                attempt.pop("variantKey")
                attempt["artifacts"] = []
            rejected = await c.post(
                base + "/result-imports", json=legacy, headers={"Idempotency-Key": str(uuid4())}
            )
            assert rejected.status_code == 422, rejected.text
            assert rejected.json()["code"] == "OFFLINE_VARIANT_FACTS_REQUIRED"
            replacement.stop()
            await replacement.close_all_connections()
            await host("execute")
            replacement = HTTPServer(control.request_callback, max_body_size=MAX_HTTP_BODY_BYTES)
            replacement.listen(c.base_url.port, "127.0.0.1")
            await host("upload")
            complete = json.loads((profile / "import-receipt.json").read_text())
            complete_report = (await c.get(base + f"/runs/{complete['runId']}/report")).json()[
                "data"
            ]
            assert complete_report["run"]["outcome"] == "PASSED", complete_report
            assert complete_report["statistics"]["caseCount"] == 2
            assert all(case["attempts"] for case in complete_report["cases"])
        assert await _online_authority(db, attempt_id, published_receipts) == before
        print(
            json.dumps(
                {
                    "actualComposedImport": "PASSED",
                    "controlDisconnected": True,
                    "onlineAttemptsUnchanged": True,
                    "scenario": scenario,
                    "events": len(events),
                    "traceSha256": trace["sha256"],
                    "officialGatePassed": False,
                    "manifestSha256": local["manifestSha256"],
                }
            )
        )
    finally:
        release_business.set()
        if replacement:
            replacement.stop()
            await replacement.close_all_connections()
        business.stop()
        await business.close_all_connections()
        if previous is None:
            approved.unlink(missing_ok=True)
        else:
            approved.write_bytes(previous)
        for directory in profile.rglob("*"):
            if directory.is_dir():
                directory.chmod(0o700)
        shutil.rmtree(profile)
