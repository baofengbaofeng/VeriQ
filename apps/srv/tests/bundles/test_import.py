"""通过历史 HTTP 端点导入离线结果及私有制品，检查重放、权限变化、上传到期和报告中离线事实的归属。"""

import json
import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / "execution"))


async def test_import_requires_authenticated_membership_before_payload(site):
    """对随机工作区提交空导入正文和有效形式的幂等键，未登录请求应优先收到身份认证失败的响应。"""
    client, _ = site
    response = await client.post(
        f"/api/v1/workspaces/{uuid4()}/result-imports",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 401, response.text


async def imported_fixture(approved_metadata, site):
    """将批准的依赖字节写入工作区，导出已发布用例并读取环境快照，组装与实际包标识及清单摘要相符的导入请求。"""
    import io
    import zipfile
    from test_auth import setup, login
    from test_workspace import workspace
    from test_export import published, environment
    from veriq_server.repositories.resource import ResourceRepository
    from veriq_server.auth.authorization import WorkspaceScope

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    async with db.sessions.begin() as session:
        for raw in approved_metadata.values():
            await ResourceRepository(session, WorkspaceScope(ws)).store(raw)
    env = await environment(c, db, ws)
    catalog = await published(
        c,
        db,
        ws,
        "catalog",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "save", "locator": {"by": "veriqId", "value": "save"}}],
        },
    )
    case = await published(
        c,
        db,
        ws,
        "case",
        "CASE",
        {
            "schemaVersion": "1.0",
            "caseKey": "read",
            "title": "Read",
            "kind": "READ",
            "roleKey": "reader",
            "catalogVersionId": catalog,
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    )
    c.headers["Idempotency-Key"] = str(uuid4())
    response = await c.post(
        f"/api/v1/workspaces/{ws}/bundles",
        json={
            "caseVersionIds": [case],
            "environmentVersionId": env,
            "validationStatus": "VALIDATED",
        },
    )
    assert response.status_code == 201, response.text
    bundle = response.json()["data"]
    archive = zipfile.ZipFile(
        io.BytesIO(
            (await c.get(f"/api/v1/workspaces/{ws}/bundles/{bundle['id']}/download")).content
        )
    )
    snapshot = json.loads(archive.read("snapshot.json"))
    actual = next(a["document"] for a in snapshot["assets"] if a["versionId"] == env)
    payload = {
        "schemaVersion": "1.0",
        "workspaceId": ws,
        "bundleId": bundle["id"],
        "localRunId": str(uuid4()),
        "deviceId": str(uuid4()),
        "source": "OFFLINE_IMPORT",
        "trustStatus": "MANAGED",
        "dirty": True,
        "revocationStatus": "CURRENT",
        "manifestSha256": bundle["manifestSha256"],
        "startedAt": "2026-11-12T00:00:00Z",
        "finishedAt": "2026-11-12T00:00:01Z",
        "outcome": "PASSED",
        "actualEnvironment": actual,
        "attempts": [
            {
                "attemptId": str(uuid4()),
                "caseVersionId": case,
                "attemptNo": 1,
                "outcome": "PASSED",
                "cleanupStatus": "NOT_REQUIRED",
                "lastSequence": 0,
                "events": [],
                "artifacts": [],
            }
        ],
    }
    return c, db, ws, payload, bundle


async def test_idempotent_import_preserves_claimed_facts_but_never_promotes_gate(
    approved_metadata, site
):
    """用相同及不同幂等键重放同一离线运行均返回原标识，改变事实则冲突，并核对报告与事件流中的非官方结论。"""

    c, _, ws, payload, _ = await imported_fixture(approved_metadata, site)
    c.headers["Idempotency-Key"] = str(uuid4())
    route = f"/api/v1/workspaces/{ws}/result-imports"
    first = await c.post(route, json=payload)
    assert first.status_code == 201, first.text
    second = await c.post(route, json=payload)
    assert second.status_code == 201, second.text
    assert first.json()["data"]["runId"] == second.json()["data"]["runId"]
    assert first.json()["data"]["source"] == "OFFLINE_IMPORT"
    assert first.json()["data"]["officialGatePassed"] is False
    c.headers["Idempotency-Key"] = str(uuid4())
    assert (await c.post(route, json=payload)).json()["data"]["runId"] == first.json()["data"][
        "runId"
    ]
    payload["dirty"] = False
    changed = await c.post(route, json=payload)
    assert changed.status_code == 409, changed.text
    run_path = f"/api/v1/workspaces/{ws}/runs/{first.json()['data']['runId']}"
    report = await c.get(run_path + "/report")
    assert report.status_code == 200, report.text
    assert report.json()["data"]["run"]["outcome"] == "INCOMPLETE"
    assert report.json()["data"]["gateNow"]["passed"] is False
    await assert_import_stream(c, run_path, report.json()["data"])


async def assert_import_stream(c, run_path, report):
    """重放导入报告流并核对报告与空在线事件列表，随后等待心跳以验证订阅在没有新事实时仍然保持连接。"""
    async with httpx.AsyncClient(
        base_url=str(c.base_url), cookies=c.cookies, headers=c.headers
    ) as raw:
        async with raw.stream("POST", run_path + "/events/stream", json={}) as response:
            assert response.status_code == 200
            lines = response.aiter_lines()
            assert (await anext(lines)).startswith("id: ")
            assert await anext(lines) == "event: report"
            data = json.loads((await anext(lines)).removeprefix("data: "))
            assert data == {"events": [], "report": report}
            assert await anext(lines) == ""
            assert await anext(lines) == ": keepalive"


async def test_import_raw_bytes_use_private_authorized_transfer_and_scoped_report(
    approved_metadata, site
):
    """上传受限 HTML 制品并导入对应尝试，核对分页及跨工作区拒绝，下载须保留原字节并使用沙箱响应头。"""
    from hashlib import sha256

    c, _, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    raw = b"<html>private offline evidence</html>"
    file = {
        "path": "report.html",
        "sha256": sha256(raw).hexdigest(),
        "sizeBytes": len(raw),
        "kind": "HTML",
        "artifactId": str(uuid4()),
        "sensitivity": "CREDENTIAL_RESTRICTED",
    }
    req = {
        "bundleId": bundle["id"],
        "localRunId": payload["localRunId"],
        "attemptId": payload["attempts"][0]["attemptId"],
        "file": file,
    }
    start = await c.post(f"/api/v1/workspaces/{ws}/result-import-uploads", json=req)
    assert start.status_code == 201, start.text
    upload = start.json()["data"]
    response = await c.put(
        upload["uploadUrl"] + "?offset=0",
        content=raw,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["complete"] is True
    payload["attempts"][0]["artifacts"] = [file]
    c.headers["Idempotency-Key"] = str(uuid4())
    imported = await c.post(f"/api/v1/workspaces/{ws}/result-imports", json=payload)
    assert imported.status_code == 201, imported.text
    report = (
        await c.get(f"/api/v1/workspaces/{ws}/runs/{imported.json()['data']['runId']}/report")
    ).json()["data"]
    attempt = report["cases"][0]["attempts"][0]["id"]
    files = await c.get(f"/api/v1/workspaces/{ws}/attempts/{attempt}/artifacts")
    assert files.status_code == 200, files.text
    assert files.json()["data"]["total"] == 1
    tail = await c.get(
        f"/api/v1/workspaces/{ws}/attempts/{attempt}/artifacts", params={"page": 2, "size": 1}
    )
    assert tail.json()["data"] == {"items": [], "page": 2, "size": 1, "total": 1, "totalPages": 1}
    assert files.json()["data"]["items"][0]["sensitivity"] == "CREDENTIAL_RESTRICTED"
    response = await c.get(f"/api/v1/workspaces/{ws}/attempts/{attempt}/artifacts/{upload['id']}")
    assert response.status_code == 200, response.text
    assert response.content == raw
    assert response.headers["content-type"] == "application/octet-stream"
    assert "sandbox" in response.headers["content-security-policy"]
    wrong = await c.get(f"/api/v1/workspaces/{uuid4()}/attempts/{attempt}/artifacts/{upload['id']}")
    assert wrong.status_code in {403, 404}


async def test_offline_pending_publication_survives_recovery_until_its_reservation_expires(
    approved_metadata, site
):
    """建立有上传预留的待发布记录，先验证恢复流程保留该记录，再令预留到期，检查同一记录转入退役状态。"""
    from datetime import timedelta
    from hashlib import sha256
    from veriq_server.db import Artifact, ArtifactPublication, OfflineImportUpload
    from veriq_server.services.publication import recover
    from veriq_server.service import now

    c, db, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    raw = b"pending offline bytes"
    file = {
        "path": "trace.zip",
        "sha256": sha256(raw).hexdigest(),
        "sizeBytes": len(raw),
        "kind": "TRACE",
        "sensitivity": "CREDENTIAL_RESTRICTED",
    }
    reply = await c.post(
        f"/api/v1/workspaces/{ws}/result-import-uploads",
        json={
            "bundleId": bundle["id"],
            "localRunId": payload["localRunId"],
            "attemptId": payload["attempts"][0]["attemptId"],
            "file": file,
        },
    )
    upload_id = reply.json()["data"]["id"]
    incarnation = str(uuid4())
    async with db.sessions.begin() as session:
        session.add(
            Artifact(
                workspace_id=ws,
                sha256=file["sha256"],
                content=None,
                size_bytes=len(raw),
                media_type="application/octet-stream",
                storage_backend="FILE",
                storage_incarnation=incarnation,
            )
        )
        session.add(
            ArtifactPublication(
                id=incarnation,
                workspace_id=ws,
                sha256=file["sha256"],
                storage_backend="FILE",
                upload_id=None,
                offline_upload_id=upload_id,
                state="PENDING",
            )
        )
        upload = await session.get(OfflineImportUpload, upload_id)
        upload.storage_incarnation = incarnation
    async with db.sessions.begin() as session:
        await recover(session, ws, 100)
        assert (await session.get(ArtifactPublication, incarnation)).state == "PENDING"
        upload = await session.get(OfflineImportUpload, upload_id)
        upload.expires_at = now() - timedelta(seconds=1)
    async with db.sessions.begin() as session:
        await recover(session, ws, 100)
        assert (await session.get(ArtifactPublication, incarnation)).state == "RETIRED"


async def test_import_replay_reauthorizes_and_chunk_cannot_finish_after_permission_revocation(
    approved_metadata, site, monkeypatch
):
    """离线制品写盘后将成员降为只读，当前分块无法确认完成，已有结果的幂等重放也须重新检查权限。"""
    from hashlib import sha256
    from sqlalchemy import select
    from veriq_server.db import WorkspaceMember
    from veriq_server.services.artifact import FileArtifactStore

    c, db, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    c.headers["Idempotency-Key"] = str(uuid4())
    route = f"/api/v1/workspaces/{ws}/result-imports"
    assert (await c.post(route, json=payload)).status_code == 201
    raw = b"authority race bytes"
    file = {
        "path": "trace.zip",
        "sha256": sha256(raw).hexdigest(),
        "sizeBytes": len(raw),
        "kind": "TRACE",
        "sensitivity": "CREDENTIAL_RESTRICTED",
    }
    reply = await c.post(
        f"/api/v1/workspaces/{ws}/result-import-uploads",
        json={
            "bundleId": bundle["id"],
            "localRunId": str(uuid4()),
            "attemptId": str(uuid4()),
            "file": file,
        },
    )
    assert reply.status_code == 201, reply.text
    original = FileArtifactStore.put

    async def put_and_revoke(self, *args, **kwargs):
        """在制品存储写入真实字节后用独立事务将当前成员降为查看者，使上传确认阶段观察到权限已经变更。"""
        await original(self, *args, **kwargs)
        async with db.sessions.begin() as session:
            member = (
                await session.execute(
                    select(WorkspaceMember).where(WorkspaceMember.workspace_id == ws)
                )
            ).scalar_one()
            member.role = "VIEWER"

    monkeypatch.setattr(FileArtifactStore, "put", put_and_revoke)
    response = await c.put(
        reply.json()["data"]["uploadUrl"] + "?offset=0",
        content=raw,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert response.status_code == 403, response.text
    replay = await c.post(route, json=payload)
    assert replay.status_code == 403, replay.text


async def test_import_rejects_execution_role_outside_signed_selection(approved_metadata, site):
    """在离线执行文档和变体摘要中同时替换签名选择的角色，即使两处互相吻合，导入端点仍须拒绝该尝试。"""
    import io
    import zipfile
    from hashlib import sha256
    from veriq_server.contracts import canonical_bytes

    c, _, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    archive = zipfile.ZipFile(
        io.BytesIO(
            (await c.get(f"/api/v1/workspaces/{ws}/bundles/{bundle['id']}/download")).content
        )
    )
    case = payload["attempts"][0]["caseVersionId"]
    source = json.loads(archive.read(f"provenance/{case}/source.json"))
    selection = json.loads(archive.read("selection.json"))
    snapshot = json.loads(archive.read("snapshot.json"))
    execution = {
        "schemaVersion": "1.0",
        "workspaceId": ws,
        "runId": payload["localRunId"],
        "caseExecutionId": str(uuid4()),
        "caseVersionId": case,
        "assetSourceHash": source["sourceHash"],
        "environmentVersionId": selection["environmentVersionId"],
        "environment": payload["actualEnvironment"],
        "roleKey": "forged_role",
        "browser": "chromium",
        "variables": {},
        "secretVersions": [],
        "authAdapters": snapshot["authAdapters"],
        "namespace": "attempt_offline",
        "attemptNo": 1,
        "suiteEntryIndex": 0,
    }
    payload["attempts"][0]["execution"] = execution
    payload["attempts"][0]["variantKey"] = sha256(
        canonical_bytes([case, 0, "forged_role", "chromium", None, None])
    ).hexdigest()
    c.headers["Idempotency-Key"] = str(uuid4())
    response = await c.post(f"/api/v1/workspaces/{ws}/result-imports", json=payload)
    assert response.status_code == 422, response.text


async def test_completed_offline_chunk_replay_rejects_changed_bytes(approved_metadata, site):
    """完成分块上传后在同一上传地址及偏移量发送不同字节，服务应返回冲突以保护已经接收的内容。"""
    from hashlib import sha256

    c, _, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    raw = b"completed-upload"
    file = {
        "path": "trace.zip",
        "sha256": sha256(raw).hexdigest(),
        "sizeBytes": len(raw),
        "kind": "TRACE",
        "sensitivity": "CREDENTIAL_RESTRICTED",
    }
    reply = await c.post(
        f"/api/v1/workspaces/{ws}/result-import-uploads",
        json={
            "bundleId": bundle["id"],
            "localRunId": payload["localRunId"],
            "attemptId": payload["attempts"][0]["attemptId"],
            "file": file,
        },
    )
    path = reply.json()["data"]["uploadUrl"] + "?offset=0"
    assert (
        await c.put(path, content=raw, headers={"Content-Type": "application/octet-stream"})
    ).status_code == 200
    changed = await c.put(
        path, content=b"changed", headers={"Content-Type": "application/octet-stream"}
    )
    assert changed.status_code == 409, changed.text


async def test_online_offline_shared_digest_aliases_preserve_live_bytes_both_directions(
    approved_metadata, site
):
    """让在线尝试与离线上传引用同一摘要，分别先使其中一方到期，检查共享制品直到最后一条引用到期才过期。"""
    from datetime import timedelta
    from hashlib import sha256
    from sqlalchemy import select
    from test_lease_mysql import queued_browser_jobs, device, auth, claim_body
    from test_completion_mysql import upload
    from veriq_server.db import Attempt, AttemptUpload, OfflineImportUpload, Artifact
    from veriq_server.service import now

    c, db, ws, _, bundle = await imported_fixture(approved_metadata, site)
    await queued_browser_jobs(c, db, ws, 1)
    credential = await device(c, ws)
    claim = (
        await c.post(
            "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
        )
    ).json()["data"]
    proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
    assert (
        await c.post(
            f"/api/v1/runtime/attempts/{claim['attemptId']}/activate",
            json=proof,
            headers=auth(credential),
        )
    ).status_code == 200
    raw = b"actual shared online offline evidence"
    digest = await upload(c, credential, claim, raw, "shared.bin", "DOWNLOAD")
    async with db.sessions() as session:
        online = (
            await session.execute(
                select(AttemptUpload).where(
                    AttemptUpload.attempt_id == claim["attemptId"], AttemptUpload.sha256 == digest
                )
            )
        ).scalar_one()
        online_path = f"/api/v1/workspaces/{ws}/attempts/{claim['attemptId']}/artifacts/{online.id}"

    async def offline_alias():
        """以登记设备身份预留并写入与在线制品相同的字节，返回新的离线上传标识，以便单独调整该引用的到期时间。"""
        file = {
            "path": "shared.bin",
            "sha256": sha256(raw).hexdigest(),
            "sizeBytes": len(raw),
            "kind": "DOWNLOAD",
            "sensitivity": "CREDENTIAL_RESTRICTED",
        }
        response = await c.post(
            f"/internal/v1/workspaces/{ws}/result-import-uploads",
            json={
                "bundleId": bundle["id"],
                "localRunId": str(uuid4()),
                "attemptId": str(uuid4()),
                "file": file,
            },
            headers=auth(credential),
        )
        assert response.status_code == 201, response.text
        row = response.json()["data"]
        result = await c.put(
            row["uploadUrl"] + "?offset=0",
            content=raw,
            headers={**auth(credential), "Content-Type": "application/octet-stream"},
        )
        assert result.status_code == 200, result.text
        return row["id"]

    first = await offline_alias()
    account = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Offline alias retention"}
        )
    ).json()["data"]
    token = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
            json={"purpose": "MAINTENANCE", "operations": ["artifacts/expire"]},
        )
    ).json()["data"]["token"]

    async def expire():
        """以具有制品到期操作权限的维护令牌运行工作区清理，每次使用独立幂等键，使各阶段均重新判断引用状态。"""
        response = await c.post(
            "/internal/v1/maintenance/artifacts/expire",
            json={"workspaceId": ws, "limit": 100},
            headers={"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
        )
        assert response.status_code == 200, response.text

    async with db.sessions.begin() as session:
        row = await session.get(OfflineImportUpload, first)
        row.expires_at = now() - timedelta(days=1)
    await expire()
    assert (await c.get(online_path)).content == raw
    second = await offline_alias()
    assert (
        await c.post(
            f"/api/v1/runtime/attempts/{claim['attemptId']}/reconcile",
            json={
                "fencingToken": claim["fencingToken"],
                "processStopped": True,
                "cleanupStatus": "NOT_REQUIRED",
                "stoppedAt": "2026-11-12T00:00:00Z",
            },
            headers=auth(credential),
        )
    ).status_code == 200
    async with db.sessions.begin() as session:
        row = await session.get(Attempt, claim["attemptId"])
        row.finished_at = now() - timedelta(days=40)
    await expire()
    assert (await c.get(online_path)).status_code == 410
    async with db.sessions() as session:
        artifact = await session.get(Artifact, (ws, digest))
        assert artifact.expired_at is None
        assert (await session.get(OfflineImportUpload, second)).expired_at is None
    async with db.sessions.begin() as session:
        row = await session.get(OfflineImportUpload, second)
        row.expires_at = now() - timedelta(days=1)
    await expire()
    async with db.sessions() as session:
        assert (await session.get(Artifact, (ws, digest))).expired_at is not None


async def test_late_offline_writer_cannot_recreate_retired_publication(
    approved_metadata, site, monkeypatch
):
    """暂停即将写入的离线上传，维护批次先退役对应存储实例，再放行写入并核对文件空标记及退役状态。"""
    import asyncio
    from datetime import timedelta
    from hashlib import sha256
    from veriq_server.db import OfflineImportUpload, ArtifactPublication, Artifact
    from veriq_server.services.artifact import FileArtifactStore
    from veriq_server.service import now

    c, db, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    raw = b"late offline writer bytes"
    file = {
        "path": "trace.zip",
        "sha256": sha256(raw).hexdigest(),
        "sizeBytes": len(raw),
        "kind": "TRACE",
        "sensitivity": "CREDENTIAL_RESTRICTED",
    }
    reply = await c.post(
        f"/api/v1/workspaces/{ws}/result-import-uploads",
        json={
            "bundleId": bundle["id"],
            "localRunId": payload["localRunId"],
            "attemptId": payload["attempts"][0]["attemptId"],
            "file": file,
        },
    )
    row = reply.json()["data"]
    account = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Offline late writer"}
        )
    ).json()["data"]
    token = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
            json={"purpose": "MAINTENANCE", "operations": ["artifacts/expire"]},
        )
    ).json()["data"]["token"]
    started, release = asyncio.Event(), asyncio.Event()
    original = FileArtifactStore.put
    seen = []

    async def paused(self, *args):
        """记录即将写入的存储对象并在调用真实写入前暂停，使测试能先退役该实例，再读取同一路径上的文件。"""
        seen.append(self)
        started.set()
        await release.wait()
        return await original(self, *args)

    monkeypatch.setattr(FileArtifactStore, "put", paused)
    pending = asyncio.create_task(
        c.put(
            row["uploadUrl"] + "?offset=0",
            content=raw,
            headers={"Content-Type": "application/octet-stream"},
        )
    )
    try:
        await asyncio.wait_for(started.wait(), 10)
        async with db.sessions.begin() as session:
            upload = await session.get(OfflineImportUpload, row["id"])
            upload.expires_at = now() - timedelta(seconds=1)
            incarnation = upload.storage_incarnation
        expired = await c.post(
            "/internal/v1/maintenance/artifacts/expire",
            json={"workspaceId": ws, "limit": 100},
            headers={"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
        )
        assert expired.status_code == 200, expired.text
        release.set()
        response = await asyncio.wait_for(pending, 10)
        assert response.status_code in {409, 410}, response.text
        assert seen[0]._path(ws, file["sha256"], incarnation).read_bytes() == b""
        async with db.sessions() as session:
            assert (await session.get(ArtifactPublication, incarnation)).state == "RETIRED"
            assert (await session.get(Artifact, (ws, file["sha256"]))).expired_at is not None
    finally:
        release.set()
        await pending


async def test_imported_result_cannot_gain_new_artifacts_after_immutable_commit(
    approved_metadata, site
):
    """完成结果导入后再次为相同包、本地运行和尝试预留一个新下载文件，服务应返回冲突以冻结制品集合。"""
    from hashlib import sha256

    c, _, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    c.headers["Idempotency-Key"] = str(uuid4())
    assert (
        await c.post(f"/api/v1/workspaces/{ws}/result-imports", json=payload)
    ).status_code == 201
    raw = b"late attachment"
    response = await c.post(
        f"/api/v1/workspaces/{ws}/result-import-uploads",
        json={
            "bundleId": bundle["id"],
            "localRunId": payload["localRunId"],
            "attemptId": payload["attempts"][0]["attemptId"],
            "file": {
                "path": "late.bin",
                "sha256": sha256(raw).hexdigest(),
                "sizeBytes": len(raw),
                "kind": "DOWNLOAD",
                "sensitivity": "CREDENTIAL_RESTRICTED",
            },
        },
    )
    assert response.status_code == 409, response.text


async def test_unlisted_prestaged_and_inflight_evidence_cannot_attach_after_import(
    approved_metadata, site, monkeypatch
):
    """先暂存一个未列入结果的文件并暂停另一个上传，导入提交后两者都无法附加到报告，迟到的写入重试也会冲突。"""
    import asyncio
    from hashlib import sha256
    from veriq_server.services.artifact import FileArtifactStore

    c, _, ws, payload, bundle = await imported_fixture(approved_metadata, site)

    async def reserve(name):
        """为同一离线运行及尝试预留具名下载文件，以文件名推导原始字节和摘要，同时返回上传地址和待写内容。"""
        raw = name.encode()
        response = await c.post(
            f"/api/v1/workspaces/{ws}/result-import-uploads",
            json={
                "bundleId": bundle["id"],
                "localRunId": payload["localRunId"],
                "attemptId": payload["attempts"][0]["attemptId"],
                "file": {
                    "path": name,
                    "sha256": sha256(raw).hexdigest(),
                    "sizeBytes": len(raw),
                    "kind": "DOWNLOAD",
                    "sensitivity": "CREDENTIAL_RESTRICTED",
                },
            },
        )
        assert response.status_code == 201, response.text
        return response.json()["data"], raw

    completed, raw = await reserve("unlisted.bin")
    assert (
        await c.put(
            completed["uploadUrl"] + "?offset=0",
            content=raw,
            headers={"Content-Type": "application/octet-stream"},
        )
    ).status_code == 200
    inflight, raw = await reserve("inflight.bin")
    started, release = asyncio.Event(), asyncio.Event()
    original = FileArtifactStore.put

    async def paused(self, *args):
        """在真正落盘前向导入协程发出就绪信号，待导入结果提交后才放行写入，以覆盖证据迟到的并发时序。"""
        started.set()
        await release.wait()
        return await original(self, *args)

    monkeypatch.setattr(FileArtifactStore, "put", paused)
    pending = asyncio.create_task(
        c.put(
            inflight["uploadUrl"] + "?offset=0",
            content=raw,
            headers={"Content-Type": "application/octet-stream"},
        )
    )
    try:
        await asyncio.wait_for(started.wait(), 10)
        c.headers["Idempotency-Key"] = str(uuid4())
        imported = await c.post(f"/api/v1/workspaces/{ws}/result-imports", json=payload)
        assert imported.status_code == 201, imported.text
        run = imported.json()["data"]["runId"]
        report = (await c.get(f"/api/v1/workspaces/{ws}/runs/{run}/report")).json()["data"]
        attempt = report["cases"][0]["attempts"][0]["id"]
        files = await c.get(f"/api/v1/workspaces/{ws}/attempts/{attempt}/artifacts")
        artifacts = files.json()["data"]
        assert artifacts["items"] == [] and artifacts["total"] == 0, files.text
        assert (
            await c.get(f"/api/v1/workspaces/{ws}/attempts/{attempt}/artifacts/{completed['id']}")
        ).status_code == 404
        release.set()
        response = await asyncio.wait_for(pending, 10)
        assert response.status_code == 409, response.text
        again = await c.put(
            inflight["uploadUrl"] + "?offset=0",
            content=raw,
            headers={"Content-Type": "application/octet-stream"},
        )
        assert again.status_code == 409, again.text
    finally:
        release.set()
        await pending


async def test_native_import_concurrent_keys_reauthorize_device_replay(approved_metadata, site):
    """以三个幂等键并发导入同一设备结果应只得到一个运行标识，随后撤销设备，重放必须返回认证失败。"""
    import asyncio
    from test_lease_mysql import device, auth

    c, _, ws, payload, _ = await imported_fixture(approved_metadata, site)
    credential = await device(c, ws)
    path = f"/internal/v1/workspaces/{ws}/result-imports"
    headers = {**auth(credential), "Idempotency-Key": str(uuid4())}
    assert (
        await c.post(path, json=payload, headers={"Idempotency-Key": str(uuid4())})
    ).status_code == 401
    responses = await asyncio.gather(
        *(
            c.post(path, json=payload, headers={**headers, "Idempotency-Key": str(uuid4())})
            for _ in range(3)
        )
    )
    assert all(r.status_code == 201 for r in responses), [r.text for r in responses]
    assert len({r.json()["data"]["runId"] for r in responses}) == 1
    assert all(r.json()["data"]["officialGatePassed"] is False for r in responses)
    assert (
        await c.post(f"/api/v1/workspaces/{ws}/runtimes/{credential['runnerId']}/revoke", json={})
    ).status_code == 200
    assert (await c.post(path, json=payload, headers=headers)).status_code == 401


async def test_import_envelope_reaches_schema_above_three_mib_and_keeps_chunk_limit(site):
    """向导入端点提交超过三 MiB 的无效正文以触发模式校验，单次分块超过一 MiB 则应直接收到体积超限响应。"""
    from test_auth import setup, login

    c, _ = site
    await setup(c)
    await login(c)
    response = await c.post(
        f"/api/v1/workspaces/{uuid4()}/result-imports",
        json={"padding": "x" * (3 * 1024 * 1024 + 1)},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert response.status_code == 400, response.text[:300]
    assert response.json()["code"] == "INVALID_REQUEST"
    chunk = await c.put(
        f"/api/v1/workspaces/{uuid4()}/result-import-uploads/{uuid4()}?offset=0",
        content=b"x" * (1024 * 1024 + 1),
        headers={"Content-Type": "application/octet-stream"},
    )
    assert chunk.status_code == 413, chunk.text


@pytest.mark.parametrize("with_online", [False, True])
async def test_offline_expiry_pagination_preserves_limit_and_continuation(
    approved_metadata, site, with_online
):
    """按每批一条清理过期离线上传，在混有在线制品和仅有离线制品时分别核对游标、剩余标记与幂等重放。"""
    from hashlib import sha256
    from datetime import timedelta
    from veriq_server.db import OfflineImportUpload
    from veriq_server.service import now

    c, db, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    for name in ["one.bin", "two.bin"]:
        response = await c.post(
            f"/api/v1/workspaces/{ws}/result-import-uploads",
            json={
                "bundleId": bundle["id"],
                "localRunId": payload["localRunId"],
                "attemptId": payload["attempts"][0]["attemptId"],
                "file": {
                    "path": name,
                    "sha256": sha256(name.encode()).hexdigest(),
                    "sizeBytes": len(name),
                    "kind": "DOWNLOAD",
                    "sensitivity": "CREDENTIAL_RESTRICTED",
                },
            },
        )
        assert response.status_code == 201, response.text
        async with db.sessions.begin() as session:
            row = await session.get(OfflineImportUpload, response.json()["data"]["id"])
            row.expires_at = now() - timedelta(seconds=1)
    if with_online:
        from test_lease_mysql import queued_browser_jobs, device, auth, claim_body
        from test_completion_mysql import upload
        from veriq_server.db import Attempt

        await queued_browser_jobs(c, db, ws, 1)
        credential = await device(c, ws)
        claim = (
            await c.post(
                "/api/v1/runtime/jobs/claim", json=claim_body(credential), headers=auth(credential)
            )
        ).json()["data"]
        proof = {k: claim[k] for k in ["leaseToken", "fencingToken"]}
        assert (
            await c.post(
                f"/api/v1/runtime/attempts/{claim['attemptId']}/activate",
                json=proof,
                headers=auth(credential),
            )
        ).status_code == 200
        await upload(c, credential, claim, b"online page", "online.bin", "DOWNLOAD")
        assert (
            await c.post(
                f"/api/v1/runtime/attempts/{claim['attemptId']}/reconcile",
                json={
                    "fencingToken": claim["fencingToken"],
                    "processStopped": True,
                    "cleanupStatus": "NOT_REQUIRED",
                    "stoppedAt": "2026-11-12T00:00:00Z",
                },
                headers=auth(credential),
            )
        ).status_code == 200
        async with db.sessions.begin() as session:
            row = await session.get(Attempt, claim["attemptId"])
            row.finished_at = now() - timedelta(days=40)
    account = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts", json={"name": "Offline pagination"}
        )
    ).json()["data"]
    token = (
        await c.post(
            f"/api/v1/workspaces/{ws}/service-accounts/{account['id']}/tokens",
            json={"purpose": "MAINTENANCE", "operations": ["artifacts/expire"]},
        )
    ).json()["data"]["token"]

    async def expire(cursor=None):
        """以同一游标及幂等键重复提交单条清理批次，对照两次响应后返回第一页或续页结果供外层核对。"""
        kwargs = {
            "json": {"workspaceId": ws, "limit": 1, **({"cursor": cursor} if cursor else {})},
            "headers": {"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4())},
        }
        response = await c.post("/internal/v1/maintenance/artifacts/expire", **kwargs)
        assert response.status_code == 200, response.text
        replay = await c.post("/internal/v1/maintenance/artifacts/expire", **kwargs)
        assert replay.json()["data"] == response.json()["data"]
        return response.json()["data"]

    page = await expire()
    for index in range(2 + int(with_online)):
        assert page["processedCount"] == 1, page
        more = index < 1 + int(with_online)
        assert page["hasMore"] is more, page
        if more:
            assert page.get("nextCursor"), page
            page = await expire(page["nextCursor"])


async def test_archived_workspace_blocks_import_replay_and_new_upload(approved_metadata, site):
    """先成功导入离线运行再归档工作区，已有运行的重放和新上传预留都应返回明确的工作区归档错误。"""
    from hashlib import sha256

    c, _, ws, payload, bundle = await imported_fixture(approved_metadata, site)
    c.headers["Idempotency-Key"] = str(uuid4())
    route = f"/api/v1/workspaces/{ws}/result-imports"
    assert (await c.post(route, json=payload)).status_code == 201
    assert (await c.delete(f"/api/v1/workspaces/{ws}")).status_code == 200
    replay = await c.post(route, json=payload)
    assert replay.status_code == 409 and replay.json()["code"] == "WORKSPACE_ARCHIVED", replay.text
    response = await c.post(
        f"/api/v1/workspaces/{ws}/result-import-uploads",
        json={
            "bundleId": bundle["id"],
            "localRunId": str(uuid4()),
            "attemptId": payload["attempts"][0]["attemptId"],
            "file": {
                "path": "archived.bin",
                "sha256": sha256(b"x").hexdigest(),
                "sizeBytes": 1,
                "kind": "DOWNLOAD",
                "sensitivity": "CREDENTIAL_RESTRICTED",
            },
        },
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "WORKSPACE_ARCHIVED", response.text


# 离线历史只保存原始回执实际提供的字段，不依据当前导入设备猜测旧平台；报告中的同一事实还必须保持原有非官方门禁，
# 不能释放任何在线容量。
@pytest.mark.parametrize(
    "scope", [None, "FULL_DESCENDANT_TREE", "CONTROLLED_WORKER_BROWSER", "NO_PROCESS_SPAWNED"]
)
async def test_import_preserves_declared_process_scope_without_inventing_history(
    approved_metadata, site, scope
):
    """将不同停止范围的离线结果送入真实导入端点并读取报告，校验原样保留实际提供的字段、旧结果保持缺字段，
    以及非官方可信门禁与在线容量始终未被提升或释放。
    """
    from sqlalchemy import select
    from veriq_server.db import OfflineAttempt, CapacityPool

    c, db, ws, payload, _ = await imported_fixture(approved_metadata, site)
    attempt = payload["attempts"][0]
    if scope is not None:
        attempt["processStopped"] = False
        attempt["processStopScope"] = scope
    response = await c.post(f"/api/v1/workspaces/{ws}/result-imports", json=payload)
    assert response.status_code == 201, response.text
    assert response.json()["data"]["officialGatePassed"] is False
    async with db.sessions() as session:
        saved = (await session.execute(select(OfflineAttempt))).scalar_one()
        assert ("processStopScope" in saved.facts) is (scope is not None)
        assert ("processStopped" in saved.facts) is (scope is not None)
        if scope is not None:
            assert saved.facts["processStopScope"] == scope
            assert saved.facts["processStopped"] is False
        assert not (await session.execute(select(CapacityPool))).first()
    run_id = response.json()["data"]["runId"]
    report = await c.get(f"/api/v1/workspaces/{ws}/runs/{run_id}/report")
    assert report.status_code == 200, report.text
    facts = report.json()["data"]["cases"][0]["attempts"][0]["facts"]
    assert ("processStopScope" in facts) is (scope is not None)
    if scope is not None:
        assert facts["processStopScope"] == scope and facts["processStopped"] is False
