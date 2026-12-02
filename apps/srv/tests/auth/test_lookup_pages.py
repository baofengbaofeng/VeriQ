"""通过真实工作区核对跨资源版本选择器和会话深链接，指定目标不需要在前端遍历此前列表页。"""

from datetime import timedelta
from uuid import UUID, uuid4

from sqlalchemy import select

from veriq_server.db import AgentTurn, Resource, ResourceVersion, User
from veriq_server.service import now
from test_auth import login, setup


async def _workspace(client):
    """只创建本测试使用的工作区，后续合成不可变版本和轮次均绑定到当前登录员工及同一工作区。"""
    await setup(client)
    await login(client)
    response = await client.post("/api/v1/workspaces", json={"key": "lookup", "name": "Lookup"})
    assert response.status_code == 201
    return response.json()["data"]["id"]


async def test_version_options_direct_page_and_selected_content(site):
    """选项页只返回版本摘要，第三页可直接读取，当前所选版本的正文通过精确标识单独获取。"""
    client, db = site
    workspace = await _workspace(client)
    foreign = await client.post("/api/v1/workspaces", json={"key": "lookup-other", "name": "Other"})
    assert foreign.status_code == 201
    foreign_workspace = foreign.json()["data"]["id"]
    resource_id = str(uuid4())
    content = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "2.0",
            "shape": "TABLE",
            "fields": {},
            "source": {"kind": "STATIC", "rows": []},
        },
    }
    ids = []
    async with db.sessions.begin() as session:
        user = await session.scalar(select(User))
        session.add(
            Resource(
                id=resource_id,
                workspace_id=workspace,
                kind="DATASET",
                key="lookup_data",
                name="Lookup dataset",
                status="PUBLISHED",
            )
        )
        await session.flush()
        for number in range(1, 32):
            identifier = str(uuid4())
            ids.append(identifier)
            session.add(
                ResourceVersion(
                    id=identifier,
                    resource_id=resource_id,
                    workspace_id=workspace,
                    kind="DATASET",
                    version_no=number,
                    draft_revision=number,
                    document_json=content,
                    sha256="a" * 64,
                    source_hash="b" * 64,
                    engine_version="test",
                    receipt_id=str(uuid4()),
                    published_by=user.id,
                    published_at=now(),
                )
            )
    # 四份合法正文合计超过桌面 32 MiB 响应预算；一次只能请求一个明确选择的正文。
    large = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"value": "string"},
            "rows": [{"key": "one", "values": {"value": "a" * (9 * 1024 * 1024)}}],
        },
    }
    for identifier in ids[:4]:
        async with db.sessions.begin() as writer:
            version = await writer.get(ResourceVersion, identifier)
            version.document_json = large

    base = f"/api/v1/workspaces/{workspace}/resource-version-options"
    response = await client.get(base, params={"page": 3, "size": 10, "kind": "DATASET"})
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["total"] == 31 and data["totalPages"] == 4
    assert [row["id"] for row in data["items"]] == ids[20:30]
    assert all("content" not in row for row in data["items"])
    assert data["items"][0]["resourceName"] == "Lookup dataset"
    for page in (1, 2):
        headers = await client.get(
            base, params={"resourceId": resource_id, "page": page, "size": 2}
        )
        assert all(len(item["sha256"]) == 64 for item in headers.json()["data"]["items"])
        assert (
            len(headers.content) < 4096
            and [r["id"] for r in headers.json()["data"]["items"]] == ids[(page - 1) * 2 : page * 2]
        )
    for identifier in (ids[0], ids[3]):
        body = await client.get(
            f"/api/v1/workspaces/{workspace}/resources/{resource_id}/versions/{identifier}"
        )
        assert body.status_code == 200 and body.json()["data"]["content"] == large

    assert (await client.get(base, params={"resourceId": str(uuid4())})).json()["data"][
        "total"
    ] == 0
    selected = await client.get(base + "/" + ids[-1])
    assert selected.status_code == 200, selected.text
    assert selected.json()["data"]["content"] == content
    uppercase = f"/api/v1/workspaces/{workspace.upper()}/resource-version-options/{ids[-1].upper()}"
    assert (await client.get(uppercase)).json()["data"] == selected.json()["data"]
    crossed = await client.get(
        f"/api/v1/workspaces/{foreign_workspace}/resource-version-options/{ids[-1]}"
    )
    assert crossed.status_code == 404 and crossed.json()["code"] == "VERSION_NOT_FOUND"
    found = (await client.get(base, params={"q": ids[-1]})).json()["data"]
    assert found["total"] == 1 and found["items"][0]["id"] == ids[-1]
    assert (await client.get(base, params={"kind": "CASE"})).json()["data"]["total"] == 0
    async with db.sessions.begin() as session:
        resource = await session.get(Resource, resource_id)
        resource.status = "ARCHIVED"
    assert (await client.get(base, params={"excludeArchived": "true"})).json()["data"]["total"] == 0
    assert (await client.get(base, params={"excludeArchived": "false"})).json()["data"][
        "total"
    ] == 31
    assert (await client.get(base + "/" + ids[-1])).status_code == 200
    for params in (
        {"excludeArchived": "yes"},
        [("excludeArchived", "true"), ("excludeArchived", "false")],
    ):
        assert (await client.get(base, params=params)).status_code == 400


async def test_exact_turn_lookup_does_not_require_loading_history_pages(site):
    """通知中的目标轮次位于历史第二页时仍可精确读取，同时不能通过另一个会话标识读取该轮次。"""
    client, db = site
    workspace = await _workspace(client)
    base = f"/api/v1/workspaces/{workspace}/agent/sessions"
    response = await client.post(base, json={"title": "Lookup conversation"})
    assert response.status_code == 201
    conversation = response.json()["data"]["id"]
    ids = []
    async with db.sessions.begin() as session:
        for index in range(31):
            identifier = str(uuid4())
            ids.append(identifier)
            session.add(
                AgentTurn(
                    id=identifier,
                    session_id=conversation,
                    request_id=str(uuid4()),
                    created_at=now() + timedelta(seconds=index),
                    text=f"Historical {index}",
                    status="FAILED",
                )
            )
    path = f"{base}/{conversation}/turns"
    exact = await client.get(path + "/" + ids[-1])
    assert exact.status_code == 200, exact.text
    assert exact.json()["data"]["id"] == ids[-1]
    assert exact.json()["data"]["text"] == "Historical 30"
    other = await client.post(base, json={"title": "Other conversation"})
    inaccessible = f"{base}/{other.json()['data']['id']}/turns/{ids[-1]}"
    assert (await client.get(inaccessible)).status_code == 404


async def test_exact_selector_filters_and_distinct_secret_references(site):
    """精确选择不能退化为模糊搜索或只扫描第一页，凭据引用在当前授权及筛选范围内由数据库去重后计数和分页。"""
    client, db = site
    workspace = await _workspace(client)
    await client.post("/api/v1/workspaces", json={"key": "lookup_other", "name": "Lookup other"})
    found = (await client.get("/api/v1/workspaces", params={"key": "lookup"})).json()["data"]
    assert found["total"] == 1 and found["items"][0]["id"] == workspace
    prefix = f"/api/v1/workspaces/{workspace}"
    async with db.sessions.begin() as session:
        for key in ("exact", "exact_other"):
            session.add(
                Resource(
                    id=str(uuid4()),
                    workspace_id=workspace,
                    kind="DATASET",
                    key=key,
                    name=key,
                    status="DRAFT",
                )
            )
    resources = (await client.get(prefix + "/resources", params={"key": "exact"})).json()["data"]
    assert resources["total"] == 1 and resources["items"][0]["key"] == "exact"
    created = []
    for ref in ("z_secret", "a_secret"):
        response = await client.post(
            prefix + "/credentials",
            json={
                "secretRef": ref,
                "value": {"token": "synthetic"},
                "allowedIdentityIds": ["editor"],
            },
        )
        assert response.status_code == 201, response.text
        created.append(response.json()["data"]["versionId"])
        assert (
            await client.post(
                prefix + f"/credentials/{ref}/versions",
                json={"value": {"token": "rotated"}, "allowedIdentityIds": ["editor"]},
            )
        ).status_code == 201
    credentials = prefix + "/credentials"
    distinct = (await client.get(credentials, params={"distinctRef": "true", "size": 1})).json()[
        "data"
    ]
    assert distinct["total"] == 2 and distinct["totalPages"] == 2
    assert distinct["items"][0]["secretRef"] == "a_secret"
    second = (
        await client.get(credentials, params={"distinctRef": "true", "page": 2, "size": 1})
    ).json()["data"]
    assert second["items"][0]["secretRef"] == "z_secret"
    exact = (await client.get(credentials, params={"versionId": created[0]})).json()["data"]
    assert exact["total"] == 1 and exact["items"][0]["versionId"] == created[0]
    assert (await client.get(credentials, params={"secretRef": "a_secret"})).json()["data"][
        "total"
    ] == 2
    assert (await client.get(credentials)).json()["data"]["total"] == 4
    for path, name, value in (
        ("/resources", "key", "exact"),
        ("/credentials", "versionId", created[0]),
        ("/credentials", "distinctRef", "true"),
    ):
        response = await client.get(prefix + path, params=[(name, value), (name, value)])
        assert response.status_code == 400, response.text


async def test_report_cases_direct_page_and_search_preserve_expiry(site):
    """报告用例从SQL直达第三页，搜索覆盖所有用例，其他页的元数据到期仍关闭整个报告。"""
    from apps.srv.tests.execution.test_lease_mysql import queued_browser_jobs
    from veriq_server.db import CaseExecution, Job

    client, db = site
    workspace = await _workspace(client)
    jobs = await queued_browser_jobs(client, db, workspace, 31)
    async with db.sessions() as session:
        run_id = (await session.get(Job, jobs[0])).run_id
        cases = list(
            (
                await session.scalars(
                    select(CaseExecution)
                    .where(CaseExecution.run_id == run_id)
                    .order_by(CaseExecution.id)
                )
            ).all()
        )
        ids = [case.id for case in cases]
    base = f"/api/v1/workspaces/{workspace}/runs/{run_id}/report/cases"
    head = await client.get(base.removesuffix("/cases") + "/header")
    assert head.status_code == 200, head.text
    assert "cases" not in head.json()["data"]
    assert head.json()["data"]["statistics"]["caseCount"] == 31
    assert head.json()["data"]["finishedCaseCount"] == 0
    response = await client.get(base, params={"page": 3, "size": 10})
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["total"] == 31 and data["totalPages"] == 4
    assert [row["id"] for row in data["items"]] == ids[20:30]
    found = (await client.get(base, params={"q": ids[-1]})).json()["data"]
    assert found["total"] == 1 and found["items"][0]["id"] == ids[-1]
    # 同样的既有用例组成历史离线运行，页码查询选出记录后，离线二次投影仍须保留相同的稳定顺序和完整搜索范围。
    from veriq_server.db import Bundle, OfflineImport, Run

    async with db.sessions.begin() as session:
        run = await session.get(Run, run_id)
        run.source = "OFFLINE_IMPORT"
        bundle_id = str(uuid4())
        session.add(
            Bundle(
                id=bundle_id,
                workspace_id=workspace,
                exported_by=run.created_by,
                manifest_hash="a" * 64,
                archive_hash="b" * 64,
                snapshot_hash=run.snapshot_hash,
                signature=b"synthetic",
                validation_status="VALIDATED",
                created_at=now(),
            )
        )
        await session.flush()
        session.add(
            OfflineImport(
                id=str(uuid4()),
                workspace_id=workspace,
                bundle_id=bundle_id,
                local_run_id=str(uuid4()),
                actor_id=run.created_by,
                run_id=run_id,
                request_hash="c" * 64,
                declared={},
                verified={},
                created_at=now(),
            )
        )
    offline = await client.get(base, params={"page": 3, "size": 10})
    assert offline.status_code == 200, offline.text
    assert [row["id"] for row in offline.json()["data"]["items"]] == ids[20:30]
    assert (await client.get(base, params={"q": ids[-1]})).json()["data"]["total"] == 1
    async with db.sessions.begin() as session:
        row = await session.get(CaseExecution, ids[-1])
        row.provenance = {**row.provenance, "metadataExpiredAt": "2020-01-01T00:00:00Z"}
    expired = await client.get(base, params={"page": 1, "size": 1})
    assert expired.status_code == 410 and expired.json()["code"] == "REPORT_EXPIRED"


async def test_runtime_status_filter_precedes_count_and_direct_page(site):
    """录制设备选择器先由SQL排除已撤销设备再计数分页，不能只在当前页隐藏它们而漏掉后续可用设备。"""
    from veriq_server.db import Runtime, RuntimeBinding

    client, db = site
    workspace = await _workspace(client)
    async with db.sessions.begin() as session:
        owner = await session.scalar(select(User))
        for index in range(32):
            identifier = str(UUID(int=index + 1))
            session.add(
                Runtime(
                    id=identifier,
                    owner_user_id=owner.id,
                    name=f"Pick {index}",
                    location="CONNECTED_LOCAL",
                    trust_status="REVOKED" if index < 26 else "USER_REGISTERED",
                    capabilities={
                        "engineVersion": "0.1.0",
                        "os": "linux",
                        "arch": "x64",
                        "browsers": [],
                    },
                    created_at=now(),
                    last_seen_at=now(),
                )
            )
            await session.flush()
            session.add(
                RuntimeBinding(
                    runtime_id=identifier,
                    workspace_id=workspace,
                    shared_with_workspace=False,
                    active=True,
                )
            )
    path = f"/api/v1/workspaces/{workspace}/runtimes"
    response = await client.get(path, params={"excludeStatus": "REVOKED", "page": 3, "size": 2})
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["total"] == 6 and data["totalPages"] == 3
    assert [item["id"] for item in data["items"]] == [str(UUID(int=31)), str(UUID(int=32))]
    assert all(item["status"] == "ONLINE" for item in data["items"])
    detail = await client.get(path + "/" + data["items"][0]["id"])
    assert detail.status_code == 200 and detail.json()["data"] == data["items"][0]
    assert (await client.get(path, params={"excludeStatus": "ONLINE"})).json()["data"][
        "total"
    ] == 26
    for params in (
        {"excludeStatus": "INVALID"},
        [("excludeStatus", "REVOKED"), ("excludeStatus", "ONLINE")],
    ):
        assert (await client.get(path, params=params)).status_code == 400


async def test_runtime_directory_mutations_preserve_owner_consent_and_revoke(site):
    from veriq_server.db import Runtime, RuntimeBinding

    client, db = site
    workspace = await _workspace(client)
    identifier = str(uuid4())
    async with db.sessions.begin() as session:
        owner = await session.scalar(select(User))
        session.add(
            Runtime(
                id=identifier,
                owner_user_id=owner.id,
                name="Native directory mutation",
                location="CONNECTED_LOCAL",
                trust_status="USER_REGISTERED",
                capabilities={
                    "engineVersion": "0.1.0",
                    "os": "linux",
                    "arch": "x64",
                    "browsers": [],
                },
                created_at=now(),
            )
        )
        await session.flush()
        session.add(RuntimeBinding(runtime_id=identifier, workspace_id=workspace, active=True))
    route = f"/api/v1/workspaces/{workspace}/runtimes/{identifier}"
    trust = {"trustStatus": "MANAGED", "allowCredentialDelivery": False}
    refusal = await client.put(route + "/trust", json=trust)
    assert refusal.status_code == 403 and refusal.json()["code"] == "OWNER_CONSENT_REQUIRED"
    granted = await client.put(
        route + "/grants",
        json={"workspaceId": workspace, "userIds": [owner.id], "sharedWithWorkspace": True},
    )
    assert granted.status_code == 200, granted.text
    assert granted.json()["data"]["sharedWithUserIds"] == [owner.id]
    approved = await client.put(route + "/trust", json=trust)
    assert approved.status_code == 200, approved.text
    delivery = await client.put(
        route + "/credential-delivery", json={"allowCredentialDelivery": True}
    )
    assert delivery.status_code == 200 and delivery.json()["data"]["allowCredentialDelivery"]
    revoked = await client.post(route + "/revoke", json={})
    assert revoked.status_code == 200 and revoked.json()["data"]["status"] == "REVOKED"
    assert not revoked.json()["data"]["allowCredentialDelivery"]
    retried = await client.post(route + "/revoke", json={})
    assert retried.json()["data"] == revoked.json()["data"]
    refused_delivery = await client.put(
        route + "/credential-delivery", json={"allowCredentialDelivery": True}
    )
    assert refused_delivery.status_code == 401
    assert (await client.get(route)).json()["data"] == revoked.json()["data"]


async def test_native_bundle_metadata_preserves_retention_history(site):
    """历史目录仍可查询已过期包，直接详情必须先验证归属再拒绝过期归档。"""
    from veriq_server.db import Artifact, Bundle

    client, db = site
    workspace = await _workspace(client)
    foreign = await client.post("/api/v1/workspaces", json={"key": "foreign", "name": "Foreign"})
    assert foreign.status_code == 201, foreign.text
    other = foreign.json()["data"]["id"]
    identifier = str(uuid4())
    archive_hash = "a" * 64
    async with db.sessions.begin() as session:
        user = await session.scalar(select(User))
        session.add(
            Artifact(
                workspace_id=workspace,
                sha256=archive_hash,
                content=b"abc",
                size_bytes=3,
                media_type="application/zip",
                storage_backend="INLINE",
            )
        )
        session.add(
            Bundle(
                id=identifier,
                workspace_id=workspace,
                exported_by=user.id,
                manifest_hash="b" * 64,
                archive_hash=archive_hash,
                snapshot_hash="c" * 64,
                signature=b"test",
                contains_draft=False,
                validation_status="VALIDATED",
                created_at=now(),
            )
        )
    path = f"/api/v1/workspaces/{workspace}/bundles"
    detail = await client.get(f"{path}/{identifier}")
    assert detail.status_code == 200, detail.text
    data = detail.json()["data"]
    assert data["manifestSha256"] == "b" * 64
    listed = await client.get(path, params={"q": "valid"})
    assert listed.status_code == 200 and listed.json()["data"]["items"] == [data]
    async with db.sessions.begin() as session:
        archive = await session.get(Artifact, (workspace, archive_hash))
        archive.expired_at = now()
    expired = await client.get(f"{path}/{identifier}")
    assert (expired.status_code, expired.json()["code"]) == (410, "BUNDLE_EXPIRED")
    crossed = await client.get(f"/api/v1/workspaces/{other}/bundles/{identifier}")
    assert (crossed.status_code, crossed.json()["code"]) == (404, "BUNDLE_NOT_FOUND")
    assert (await client.get(path)).json()["data"]["items"] == [data]
