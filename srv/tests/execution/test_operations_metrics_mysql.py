"""运维指标验收通过员工会话读取真实工作区聚合，以不等量合成数据给出八分组的独立字面预期和隔离反例。
所有模型费用均为数据库记录，不调用模型提供方。
"""

import asyncio
import datetime
import time
import uuid
from collections.abc import Awaitable, Callable
from typing import Any, cast

import httpx
import pytest

import test_lifecycle_http_mysql as lifecycle
import test_workspace
from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.devices.models import RuntimeBindingRow, RuntimeRow
from srv.execution.models import AttemptRow, CapacityPoolRow, ResourceLeaseRow
from srv.persistence.db import Database
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.persistence.optional_values import ABSENT_TIME
from srv.reports.models import ArtifactDeletionRow, ArtifactPublicationRow, ArtifactRow
from srv.core import clock
from srv.core import validation

Site = tuple[httpx.AsyncClient, Database]


def route(workspace_id: str) -> str:
    """工作区始终来自路径而不是任意查询条件，所有授权与数据断言都通过同一个真实路由入口执行以避免替代测试。
    不直接调用生产聚合函数读取指标。
    """
    return f"/api/v1/workspaces/{workspace_id}/operations/metrics"


def metrics(
    response: httpx.Response, workspace_id: str, database_time: datetime.datetime | None = None
) -> dict[str, Any]:
    """先排除私有载荷和内部池标识再比较成功信封，随后校验契约、观测时间及所有数值为非负整数的共同约束。
    字面业务预期由各测试独立给出。
    """
    if any(
        value in response.text
        for value in (lifecycle.PRIVATE, "01/workspace/", "00/global/", "lease_token_hash")
    ):
        pytest.fail("Metrics exposed private fixture data", pytrace=False)
    body = lifecycle.checked(response, 200)
    result: dict[str, Any] = body["data"]
    validation.validate_api("OperationsMetricsDTO", result)
    assert set(result) == {
        "workspaceId",
        "observedAt",
        "queue",
        "cleanup",
        "capacity",
        "leases",
        "heartbeat",
        "events",
        "storage",
        "modelCost",
    }
    assert result["workspaceId"] == workspace_id
    observed = datetime.datetime.fromisoformat(result["observedAt"].replace("Z", "+00:00"))
    assert observed.utcoffset() == datetime.timedelta(0)
    assert abs((datetime.datetime.now(datetime.timezone.utc) - observed).total_seconds()) < 30
    if database_time is not None:
        assert (
            abs((observed - database_time.replace(tzinfo=datetime.timezone.utc)).total_seconds())
            < 30
        )
    groups = {key: value for key, value in result.items() if isinstance(value, dict)}
    assert len(groups) == 8
    assert all(
        isinstance(number, int) and not isinstance(number, bool) and number >= 0
        for group in groups.values()
        for number in group.values()
    )
    return groups


async def assert_nonmember_system_admin(client: httpx.AsyncClient, workspace_id: str) -> None:
    """独立系统管理员可以读取自己创建的工作区，却不能跨越已有工作区的成员边界，从而区分系统身份与当前空间角色。
    用户创建、登录与空间创建均通过真实接口完成。
    """
    created = await client.post(
        "/api/v1/admin/users",
        json={
            "email": "outsider@example.com",
            "displayName": "Outsider",
            "password": "Long password 123!",
            "systemAdmin": True,
        },
    )
    assert created.status_code == 201
    async with test_workspace.client(client, "outsider@example.com") as outsider:
        private = await lifecycle.create_workspace(outsider, "private")
        assert metrics(await outsider.get(route(private)), private)
        lifecycle.checked(await outsider.get(route(workspace_id)), 403, "WORKSPACE_FORBIDDEN")


# 既有员工会话在连续角色及成员变化后请求同一路由，因此需要保留原身份与当前治理变量验证即时撤权。
async def test_metrics_current_employee_roles_membership_and_workspace_isolation(
    site: Site,
) -> None:
    """指标要求当前员工会话和目标工作区管理角色，系统管理员并非隐式成员，已有会话在降权或停用后立即失去读取权限。
    同时覆盖另一工作区管理者、匿名请求及显式提交服务令牌的请求。
    """
    client, database, workspace_id = await lifecycle.initialized(site)
    del database
    other = await lifecycle.create_workspace(client, "other")
    assert metrics(await client.get(route(workspace_id)), workspace_id)
    member_id: str = await cast(
        Callable[[httpx.AsyncClient, str, str, str], Awaitable[str]], test_workspace.new_member
    )(client, workspace_id, "member@example.com", "ADMIN")
    async with test_workspace.client(client, "member@example.com") as member:
        assert metrics(await member.get(route(workspace_id)), workspace_id)
        lifecycle.checked(await member.get(route(other)), 403, "WORKSPACE_FORBIDDEN")
        membership = f"/api/v1/workspaces/{workspace_id}/members/{member_id}"
        for role, status in (("VIEWER", "ACTIVE"), ("ADMIN", "DISABLED"), ("ADMIN", "ACTIVE")):
            assert (
                await client.put(membership, json={"role": role, "status": status})
            ).status_code == 200
            response = await member.get(route(workspace_id))
            if role == "ADMIN" and status == "ACTIVE":
                assert metrics(response, workspace_id)
            else:
                lifecycle.checked(response, 403, "WORKSPACE_FORBIDDEN")
        assert (await client.delete(membership)).status_code == 200
        lifecycle.checked(await member.get(route(workspace_id)), 403, "WORKSPACE_FORBIDDEN")
    await assert_nonmember_system_admin(client, workspace_id)
    token = (await lifecycle.maintenance_token(client, workspace_id))[1]
    async with httpx.AsyncClient(base_url=str(client.base_url)) as external:
        lifecycle.checked(await external.get(route(workspace_id)), 401, "AUTHENTICATION_REQUIRED")
        lifecycle.checked(
            await external.get(
                route(workspace_id), headers={"Authorization": "Bearer " + token["token"]}
            ),
            401,
            "EMPLOYEE_SESSION_REQUIRED",
        )
    lifecycle.checked(
        await client.get(
            route(workspace_id), headers={"Authorization": "Bearer " + token["token"]}
        ),
        401,
        "EMPLOYEE_SESSION_REQUIRED",
    )
    assert metrics(await client.get(route(workspace_id)), workspace_id)


def seed_costs(alias: str, workspace_id: str, actor: str, other: bool) -> None:
    """为两个工作区构造有价、预留和未知账单，确保实际计费与预算占用分别按当前工作区汇总。"""
    provider_id = str(uuid.uuid4())
    attributed = f"USER:{actor}"
    AiProviderRow.objects.using(alias).create(
        business_id=provider_id,
        workspace_id=workspace_id,
        revision=1,
        config={"private": lifecycle.PRIVATE},
        enabled=False,
        has_public_base_url=False,
        key_id="synthetic-key",
        key_version=str(uuid.uuid4()),
        nonce=b"synthetic",
        ciphertext=b"synthetic",
        created_by=attributed,
        updated_by=attributed,
    )
    rows = [("SUCCEEDED", 19, 71), ("RUNNING", 5, 13), ("FAILED", None, 97)]
    if other:
        rows = [("RUNNING", 31, 37), ("CANCELLED", None, 101), ("SUCCEEDED", None, 103)]
    for status, cost, reserved in rows:
        AiGenerationRow.objects.using(alias).create(
            business_id=str(uuid.uuid4()),
            workspace_id=workspace_id,
            provider_id=provider_id,
            actor_id=actor,
            request_id=str(uuid.uuid4()),
            request_hash="f" * 64,
            created_at=clock.now(),
            month="2026-11",
            status=status,
            purpose="DRAFT",
            reserved_micros=reserved,
            cost_micros=cost or 0,
            has_cost_micros=cost is not None,
            data={"private": lifecycle.PRIVATE},
            created_by=attributed,
            updated_by=attributed,
        )


def seed_execution_metrics(
    alias: str, workspace_id: str, other: str, actor: str
) -> tuple[AttemptRow, ...]:
    """记录不等量的当前任务、尝试、报告子事件和清理回执，使各组范围和筛选口径可以在真实库中比较。"""
    first = lifecycle.seed_attempt(
        alias,
        workspace_id,
        actor,
        lifecycle.AttemptSpec(phase="RUNNING", owner_state="RUNNING", capacity="HELD", sequence=5),
    )
    second = lifecycle.seed_attempt(
        alias,
        workspace_id,
        actor,
        lifecycle.AttemptSpec(
            phase="LEASED", owner_state="QUEUED", capacity="QUARANTINED", sequence=2, expired=False
        ),
        identity=(first.runtime_id, None),
    )
    finished = lifecycle.seed_attempt(
        alias, workspace_id, actor, lifecycle.AttemptSpec(sequence=99)
    )
    AttemptRow.objects.using(alias).filter(pk=finished.pk).update(
        facts={"metadataExpiredAt": "2020-01-01T00:00:00Z", "private": lifecycle.PRIVATE},
    )
    b_attempt = lifecycle.seed_attempt(alias, other, actor, lifecycle.AttemptSpec(sequence=0))
    for attempt, sequence in ((first, 1), (first, 2), (second, 1), (finished, 1), (b_attempt, 1)):
        lifecycle.seed_event(alias, attempt, sequence)
    lifecycle.seed_cleanup(alias, finished, actor, ("QUEUED", None))
    lifecycle.seed_cleanup(alias, finished, actor, ("FINISHED", "PASSED"))
    return first, second, finished, b_attempt


def seed_heartbeat_metrics(alias: str, attempts: tuple[AttemptRow, ...], actor: str) -> None:
    """根据有效绑定插入新鲜、陈旧、未知心跳和未绑定设备，验证跨工作区去重且不会统计失效绑定。"""
    first, finished = attempts[0], attempts[2]
    workspace_id, other = first.workspace_id, attempts[3].workspace_id
    old = clock.now() - datetime.timedelta(days=400)
    attributed = f"USER:{actor}"
    runtimes = RuntimeRow.objects.using(alias)
    assert (
        runtimes.filter(business_id=first.runtime_id).update(
            last_seen_at=clock.now() + datetime.timedelta(days=1),
            has_last_seen_at=True,
        )
        == 1
    )
    assert (
        runtimes.filter(business_id=finished.runtime_id).update(
            last_seen_at=old, has_last_seen_at=True
        )
        == 1
    )
    bindings = RuntimeBindingRow.objects.using(alias)
    bindings.create(
        runtime_id=first.runtime_id,
        workspace_id=other,
        active=True,
        shared_with_workspace=False,
        allow_credential_delivery=False,
        created_by=attributed,
        updated_by=attributed,
    )
    for name, bound in (("Inactive stale", True), ("Unbound stale", False)):
        runtime = runtimes.create(
            business_id=str(uuid.uuid4()),
            owner_user_id=actor,
            has_owner_user_id=True,
            has_owner_service_account_id=False,
            name=name,
            location="CONNECTED_LOCAL",
            trust_status="TRUSTED",
            capabilities={},
            created_at=old,
            created_by=attributed,
            updated_by=attributed,
        )
        if bound:
            bindings.create(
                runtime_id=runtime.business_id,
                workspace_id=workspace_id,
                active=False,
                shared_with_workspace=False,
                allow_credential_delivery=False,
                created_by=attributed,
                updated_by=attributed,
            )


def seed_capacity_metrics(alias: str, attempts: tuple[AttemptRow, ...]) -> None:
    """按路径范围登记工作区池、全局池与对照池，同时用每种资源租约状态验证真实聚合区分。"""
    first, second, finished, b_attempt = attempts
    workspace_id, other = first.workspace_id, b_attempt.workspace_id
    pools = CapacityPoolRow.objects.using(alias)
    for kind, limit, used in (("browser", 5, 2), ("compile", 3, 1), ("cleanup", 4, 2)):
        pools.create(key=f"01/workspace/{workspace_id}/{kind}", limit=limit, used=used)
    pools.create(key="00/global/browser", limit=99, used=89)
    pools.create(key=f"01/workspace/{other}/browser", limit=11, used=7)
    for attempt, state in ((first, "HELD"), (second, "QUARANTINED"), (finished, "RELEASED")):
        ResourceLeaseRow.objects.using(alias).create(
            attempt_id=attempt.business_id,
            workspace_id=workspace_id,
            pool_key=f"01/workspace/{workspace_id}/browser",
            state=state,
            created_by=attempt.created_by,
            updated_by=attempt.updated_by,
        )


def seed_storage_metrics(alias: str, first: AttemptRow, b_attempt: AttemptRow) -> None:
    """构造当前与过期制品、上传及发布删除状态，使用足以区分两个工作区的不同字节数和状态组合。"""
    old = clock.now() - datetime.timedelta(days=400)
    identity = {"created_by": first.created_by, "updated_by": first.updated_by}
    for ws, digest, size, expired in (
        (first.workspace_id, "1" * 64, 11, False),
        (first.workspace_id, "2" * 64, 1000, True),
        (b_attempt.workspace_id, "3" * 64, 23, False),
    ):
        ArtifactRow.objects.using(alias).create(
            workspace_id=ws,
            sha256=digest,
            size_bytes=size,
            content=b"synthetic",
            has_content=True,
            media_type="application/octet-stream",
            created_at=clock.now(),
            expired_at=old if expired else ABSENT_TIME,
            has_expired_at=expired,
            deleted_at=old if expired else ABSENT_TIME,
            has_deleted_at=expired,
            **identity,
        )
    for ws, done in (
        (first.workspace_id, False),
        (first.workspace_id, True),
        (b_attempt.workspace_id, False),
        (b_attempt.workspace_id, False),
    ):
        ArtifactDeletionRow.objects.using(alias).create(
            business_id=str(uuid.uuid4()),
            workspace_id=ws,
            sha256="4" * 64,
            storage_backend="FILE",
            storage_incarnation=str(uuid.uuid4()),
            has_storage_incarnation=True,
            deleted_at=old if done else ABSENT_TIME,
            has_deleted_at=done,
            **identity,
        )
    pending = lifecycle.seed_upload(alias, first)
    complete = lifecycle.seed_upload(alias, first, complete=True)
    lifecycle.seed_upload(alias, first, expired_at=old)
    other_upload = lifecycle.seed_upload(alias, b_attempt)
    lifecycle.seed_upload(alias, b_attempt)
    for upload, state in (
        (pending, "PENDING"),
        (complete, "COMMITTED"),
        (complete, "RETIRED"),
        (other_upload, "PENDING"),
        (other_upload, "PENDING"),
    ):
        ArtifactPublicationRow.objects.using(alias).create(
            business_id=str(uuid.uuid4()),
            workspace_id=upload.workspace_id,
            upload_id=upload.business_id,
            has_upload_id=True,
            sha256=upload.sha256,
            storage_backend="FILE",
            state=state,
            **identity,
        )


# 八组指标共用不等量数据和筛选反例，单个事务明确列出持久化关系以防独立初始化掩盖工作区串扰。
async def test_metrics_exact_eight_groups_and_unequal_workspace_counterexamples(
    site: Site,
) -> None:
    """两工作区使用不同队列、租约、事件、存储和账单数值，逐组比较字面预期并放入完成、到期、禁用绑定等筛选反例。
    预期不调用生产聚合函数，也不从返回结果复制业务数值。
    """
    client, database, workspace_id = await lifecycle.initialized(site)
    other = await lifecycle.create_workspace(client, "other")
    actor = (await client.get("/api/v1/account")).json()["data"]["id"]
    alias = orm_alias(database.settings)

    def prepare_metrics():
        attempts = seed_execution_metrics(alias, workspace_id, other, actor)
        seed_heartbeat_metrics(alias, attempts, actor)
        seed_capacity_metrics(alias, attempts)
        seed_storage_metrics(alias, attempts[0], attempts[3])
        seed_costs(alias, workspace_id, actor, False)
        seed_costs(alias, other, actor, True)
        return database_utc(alias)

    observed_at = await run_orm_transaction(alias, prepare_metrics)
    expected = {
        "queue": {"RUNNING": 1, "QUEUED": 2, "FINISHED": 2},
        "cleanup": {"QUEUED": 1, "FINISHED": 1},
        "capacity": {
            "HELD": 1,
            "QUARANTINED": 1,
            "RELEASED": 1,
            "browserLimit": 5,
            "browserUsed": 2,
            "compileLimit": 3,
            "compileUsed": 1,
            "cleanupLimit": 4,
            "cleanupUsed": 2,
        },
        "leases": {"active": 2, "expired": 1},
        "heartbeat": {"devices": 2, "stale": 1},
        "events": {"persisted": 3, "accepted": 7, "backlog": 4},
        "storage": {
            "objects": 2,
            "bytes": 18,
            "pendingDeletions": 1,
            "pendingPublications": 1,
            "incompleteUploads": 1,
        },
        "modelCost": {"recordedMicros": 24, "reservedMicros": 13, "unknown": 1},
    }
    assert metrics(await client.get(route(workspace_id)), workspace_id, observed_at) == expected
    assert metrics(await client.get(route(other)), other, observed_at) == {
        "queue": {"FINISHED": 1},
        "cleanup": {},
        "capacity": {
            "browserLimit": 11,
            "browserUsed": 7,
            "compileLimit": 1,
            "compileUsed": 0,
            "cleanupLimit": 1,
            "cleanupUsed": 0,
        },
        "leases": {"active": 0, "expired": 0},
        "heartbeat": {"devices": 2, "stale": 1},
        "events": {"persisted": 1, "accepted": 0, "backlog": 0},
        "storage": {
            "objects": 2,
            "bytes": 30,
            "pendingDeletions": 2,
            "pendingPublications": 2,
            "incompleteUploads": 2,
        },
        "modelCost": {"recordedMicros": 31, "reservedMicros": 37, "unknown": 2},
    }


async def test_metrics_empty_workspace_defaults_and_zero_groups(site: Site) -> None:
    """空工作区没有容量池时使用既定浏览器与编译清理默认值，其余分组明确为零或空状态映射而非未知账单伪值。
    该独立样本也约束聚合不能读取安装全局数据。
    """
    client, database, workspace_id = await lifecycle.initialized(site)
    del database
    assert metrics(await client.get(route(workspace_id)), workspace_id) == {
        "queue": {},
        "cleanup": {},
        "capacity": {
            "browserLimit": 2,
            "browserUsed": 0,
            "compileLimit": 1,
            "compileUsed": 0,
            "cleanupLimit": 1,
            "cleanupUsed": 0,
        },
        "leases": {"active": 0, "expired": 0},
        "heartbeat": {"devices": 0, "stale": 0},
        "events": {"persisted": 0, "accepted": 0, "backlog": 0},
        "storage": {
            "objects": 0,
            "bytes": 0,
            "pendingDeletions": 0,
            "pendingPublications": 0,
            "incompleteUploads": 0,
        },
        "modelCost": {"recordedMicros": 0, "reservedMicros": 0, "unknown": 0},
    }


@pytest.mark.parametrize(
    "actual_deadline", [False, True], ids=["query-timeout", "real-ten-second-deadline"]
)
async def test_metrics_timeout_standard_503_and_actual_handler_deadline(
    site: Site, monkeypatch: pytest.MonkeyPatch, actual_deadline: bool
) -> None:
    """聚合测试依赖的即时超时及 MySQL 请求超过真实十秒预算均返回结构化不可用错误。"""
    from django.db import connections
    from srv.operations import operations_drf

    client, database, workspace_id = await lifecycle.initialized(site)
    del database
    entered, cancelled = asyncio.Event(), asyncio.Event()
    loop = asyncio.get_running_loop()

    def unavailable(alias: str, target: str) -> dict[str, Any]:
        assert target == workspace_id
        loop.call_soon_threadsafe(entered.set)
        if not actual_deadline:
            raise TimeoutError("Synthetic metrics dependency timeout")
        try:
            with connections[alias].cursor() as cursor:
                cursor.execute("SELECT id FROM veriq_installation WHERE SLEEP(60) = 0")
        finally:
            loop.call_soon_threadsafe(cancelled.set)
        pytest.fail("Blocked MySQL SELECT unexpectedly completed")

    monkeypatch.setattr(operations_drf, "workspace_metrics", unavailable)
    started = time.monotonic()
    request = asyncio.create_task(client.get(route(workspace_id), timeout=15))
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        response = await asyncio.wait_for(request, timeout=14)
        elapsed = time.monotonic() - started
        body = lifecycle.checked(response, 503, "METRICS_UNAVAILABLE")
        assert body["message"] == "Metrics query timed out"
        assert set(body) == {"code", "message", "details", "requestId"}
        assert body["details"] == {}
        if actual_deadline:
            assert cancelled.is_set()
            assert 9 <= elapsed < 14
        else:
            assert elapsed < 3
    finally:
        if not request.done():
            request.cancel()
        await asyncio.gather(request, return_exceptions=True)
