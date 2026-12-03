"""节点本地 Worker 处理已冻结的校验作业，短事务领取与核验回执，Node 编译在独立子进程中运行。

数据库期限和独立围栏只授权当前服务端编译结果，历史设备尝试仍拥有原有的独立回执路径。
"""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from logging import WARNING
from typing import Any, TYPE_CHECKING
from time import monotonic
from uuid import uuid4

from django.db import DatabaseError, transaction
from django.db.models import (
    Case,
    CharField,
    Count,
    Exists,
    F,
    IntegerField,
    Min,
    OuterRef,
    Q,
    QuerySet,
    Sum,
    Value,
    When,
)
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.core.log import NOTICE, log
from srv.operations.audit_context import audit_actor, use_audit_actor
from srv.core.logging_context import new_trace, use_trace
from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.persistence.db import Database
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_transaction
from srv.persistence.optional_values import ABSENT_TIME
from srv.execution.server_compiler import (
    ServerCompileError,
    compile_snapshot,
    compiler_tools_ready,
    local_release_available,
)
from srv.core.problem import Problem
from srv.config.settings import Settings
from srv.resources.datasets.services.connected_datasets import (
    http_capabilities,
    project_source,
)
from srv.execution.services.engines import ApprovedEngines, supports_validation
from srv.execution.services.local_compiler import LocalCompiler

if TYPE_CHECKING:
    from srv.execution.models import JobRow
    from srv.execution.services.candidate_sources_orm import CandidateSources

_LEASE = timedelta(minutes=5)
_BUILD_LIMIT = 240
_IDLE_POLL = 1
_OBSERVE_INTERVAL = 30
_MAX_DB_RETRY = 30
# 各错误码对应 MySQL 的连接中断、死锁或锁等待超时，迁移缺失和权限配置故障不会在轮询中被隐藏。
_TRANSIENT_MYSQL_ERRORS = (1205, 1213, 2002, 2003, 2006, 2013, 2055)


@dataclass(frozen=True)
class _Claim:
    """领取后将数据库读出的不可变输入随围栏带到编译进程，回写仍需重新核对持久作业和批准库存。"""

    job_id: str
    compilation_id: str
    source_digests: tuple[str, str]
    inventory_hash: str
    engine: dict[str, Any]
    snapshot: dict[str, Any]
    connected: bool


def _invalid_output(message: str) -> Problem:
    """将编译产物核对失败统一归入稳定的问题码，展示可定位的固定说明而不回传编译器原始异常。"""
    return Problem(409, "INVALID_COMPILED_BUNDLE", message)


def verify_compiled_output(
    snapshot: dict[str, Any],
    engine: dict[str, Any],
    bundle_bytes: bytes,
    files: dict[str, bytes],
    *,
    connected: bool,
) -> None:
    """核对实际编译字节、固定库存和冻结入口，任何描述符对应的成员都须在签发回执前验证摘要及长度。"""
    bundle = json.loads(bundle_bytes)
    if (
        validate_schema("CompiledAssetBundle", bundle)
        or canonical_bytes(bundle) != bundle_bytes
        or bundle["sourceHash"] != snapshot["sourceHash"]
        or any(
            bundle[key] != engine[key]
            for key in ("engineVersion", "compilerVersion", "runnerSdkVersion", "dependencies")
        )
    ):
        raise _invalid_output("Compiled descriptor differs from frozen source or approved engine")

    # 描述符中的路径不是文件系统读取请求，仅能匹配编译桥已安全读取并返回的同名文件和实际字节。
    declared = {item["path"]: item for item in bundle["files"]}
    approved = {item["path"]: item for item in engine["files"]}
    if (
        len(declared) != len(bundle["files"])
        or set(files) != set(declared) | {"engine/compiler.tgz"}
        or "engine/compiler.tgz" in declared
        or any(
            declared.get(path) != entry
            for path, entry in approved.items()
            if path != "engine/compiler.tgz"
        )
    ):
        raise _invalid_output("Compiled inventory differs from approved files")
    for path, content in files.items():
        entry = approved[path] if path == "engine/compiler.tgz" else declared[path]
        if entry["sizeBytes"] != len(content) or entry["sha256"] != sha256(content).hexdigest():
            raise _invalid_output("Compiled file bytes differ from retained descriptor")

    # 入口必须精确对应服务端冻结的 CASE 版本，零入口输出只能作为资源校验产物保留。
    case_ids = sorted(snapshot["entryCaseVersionIds"])
    entries = bundle["entrypoints"]
    if (
        sorted(entry["caseVersionId"] for entry in entries) != case_ids
        or bool(bundle.get("validationOnly")) != (not case_ids)
        or (not case_ids and "validation.ts" not in files)
        or any(
            entry["path"] != f"cases/{entry['caseVersionId']}.test.ts" or entry["path"] not in files
            for entry in entries
        )
    ):
        raise _invalid_output("Compiled entrypoints differ from frozen source")

    # 可执行入口的旁车省略临时验证目标，联网投影从同一份冻结文档推导，不能替换成客户端声明的快照。
    expected = (
        {key: value for key, value in snapshot.items() if key != "validationTarget"}
        if case_ids
        else snapshot
    )
    if connected:
        expected = project_source(expected)
    if files.get("source/asset-snapshot.json") != canonical_bytes(expected):
        raise _invalid_output("Compiled source sidecar differs from frozen source")
    plans = json.loads(files.get("metadata/expected-plans.json", b"null"))
    if (
        validate_schema("ExpectedPlansV1", plans)
        or sorted(plan["caseVersionId"] for plan in plans["cases"]) != case_ids
    ):
        raise _invalid_output("Compiled expected plans differ from frozen source")


def _authorize(alias: str, job: JobRow) -> None:
    """领取与接纳结果均复查当前发起者的空间权限，计划兼容重验证沿用独立服务主体的授权规则。"""
    from srv.accounts.models import EmployeeRow
    from srv.execution.services.run_access_orm import execution_bearer, require_plan
    from srv.resources.models import ResourceRow
    from srv.workspaces.models import ServiceTokenRow, WorkspaceRow
    from srv.workspaces.services.access_orm import member_workspaces, workspace_actor

    try:
        if job.has_requester_service_token_id:
            plan_id = job.required_capabilities.get("revalidationPlanId")
            if not isinstance(plan_id, str):
                raise Problem(403, "REQUESTER_REVOKED", "Current plan scope required")
            workspace = (
                WorkspaceRow.objects.using(alias).filter(business_id=job.workspace_id).first()
            )
            if workspace is None:
                raise Problem(403, "REQUESTER_REVOKED", "Workspace is unavailable")
            principal = execution_bearer(
                alias,
                ServiceTokenRow.objects.using(alias).filter(
                    business_id=job.requester_service_token_id
                ),
            )
            require_plan(alias, workspace, principal, plan_id, "trigger")
            return
        if (
            not EmployeeRow.objects.using(alias)
            .filter(business_id=job.initiator_user_id, disabled=False)
            .exists()
        ):
            raise Problem(403, "REQUESTER_REVOKED", "Validation requester is inactive")
        workspace = (
            member_workspaces(alias, job.initiator_user_id)
            .filter(business_id=job.workspace_id)
            .first()
        )
        if workspace is None:
            raise Problem(403, "REQUESTER_REVOKED", "Current workspace membership required")
        scope = WorkspaceScope(workspace.business_id)
        actor = workspace_actor(job.initiator_user_id, workspace)
        published = job.required_capabilities.get("publishedValidationJobId")
        Authorization.require(actor, scope, Permission.EXECUTE if published else Permission.EDIT)
        if workspace.archived:
            raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
        if published:
            return
        resource = (
            ResourceRow.objects.using(alias)
            .filter(workspace_id=job.workspace_id, business_id=job.subject_id)
            .first()
        )
        if resource is None:
            raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
        if resource.kind == "ENVIRONMENT":
            Authorization.require(actor, scope, Permission.MANAGE_ENVIRONMENT)
        if resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
    except Problem as error:
        if error.status not in (401, 403, 404):
            raise
        # 原请求者权限变化只终结持有当前围栏的校验，后来获得权限的操作者仍能显式提交同一修订的新校验。
        raise Problem(
            403, "REQUESTER_REVOKED", "Validation requester authorization is inactive"
        ) from None


def _source(sources: CandidateSources, job: JobRow) -> tuple[dict[str, Any], bool]:
    """核对冻结源和清单的摘要、工作区、资源、修订及引擎，按原协议验证通过后补齐历史验证作业的联网投影。"""
    from srv.reports.artifact_orm import read_native_artifact

    def artifact(digest: str) -> bytes:
        """按待编译作业的工作区和摘要读取冻结字节，同时验证实际内容，防止其他工作区的相同摘要被误用。"""
        return read_native_artifact(sources.alias, job.workspace_id, digest).content

    snapshot = json.loads(artifact(job.snapshot_hash))
    manifest = json.loads(artifact(job.manifest_hash))
    if validate_schema("AssetSnapshotV1", snapshot) or "validationTarget" not in snapshot:
        raise Problem(409, "INVALID_COMPILED_SOURCE", "Frozen validation source has invalid shape")
    if (
        snapshot["workspaceId"] != job.workspace_id
        or snapshot["engineVersion"] != job.required_capabilities.get("engineVersion")
        or asset_source_hash(snapshot) != snapshot["sourceHash"]
        or snapshot["validationTarget"]["resourceId"] != job.subject_id
    ):
        raise Problem(409, "INVALID_COMPILED_SOURCE", "Frozen validation source is inconsistent")
    connected = bool(job.required_capabilities.get("connectedDatasets"))
    projected = project_source(snapshot) if connected else snapshot
    expected = {
        "schemaVersion": "1.0",
        "workspaceId": job.workspace_id,
        "jobId": job.business_id,
        "kind": "VALIDATE",
        "resourceId": job.subject_id,
        "revision": snapshot["validationTarget"]["revision"],
        "sourceHash": snapshot["sourceHash"],
        "engineVersion": snapshot["engineVersion"],
        "snapshotSha256": sha256(canonical_bytes(projected)).hexdigest(),
    }
    if manifest != expected or artifact(expected["snapshotSha256"]) != canonical_bytes(projected):
        raise Problem(409, "INVALID_COMPILED_SOURCE", "Frozen validation manifest is inconsistent")
    # 清单须先与原协议的冻结输入完全吻合，才可升级尚未执行的历史验证，避免把损坏的来源改写成可信投影。
    if (not connected and any(asset["kind"] == "DATASET" for asset in snapshot["assets"])) or (
        connected
        and not job.required_capabilities.get("httpDatasets")
        and http_capabilities(snapshot)
    ):
        with transaction.atomic(using=sources.alias):
            sources.upgrade_queued(job)
            job.save(update_fields=["manifest_hash", "required_capabilities"])
    return snapshot, bool(job.required_capabilities.get("connectedDatasets"))


def _error_result(code: str, diagnostics: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """保留编译器安全结构化诊断及错误码，超界或不符合契约的值不进入作业响应和审计记录。"""
    result: dict[str, Any] = {
        "errorCode": code if re.fullmatch(r"[A-Z][A-Z0-9_]{0,79}", code) else "COMPILATION_FAILED"
    }
    if (
        diagnostics
        and len(diagnostics) <= 100
        and all(not validate_schema("CompilerDiagnosticV1", entry) for entry in diagnostics)
    ):
        result["diagnostics"] = diagnostics
    return result


def _finish_job(alias: str, job: JobRow, outcome: str, error: dict[str, Any] | None = None) -> None:
    """在同一个安装事务结束本次编译围栏并写入原发起人的审计，让终态与责任主体一同持久化。"""
    from srv.execution.models import JobRow
    from srv.operations.domain_audit_orm import record_domain_audit

    actor = audit_actor()
    JobRow.objects.using(alias).filter(pk=job.pk).update(
        state="FINISHED",
        outcome_value=outcome,
        has_outcome=True,
        wait_reason_value="",
        has_wait_reason=False,
        server_compile_expires_at_value=ABSENT_TIME,
        has_server_compile_expires_at=False,
        server_compile_result=error,
        updated_by=actor,
    )
    event = (
        "resource.server_compilation_finished"
        if outcome == "PASSED"
        else "resource.server_compilation_failed"
    )
    record_domain_audit(
        alias,
        actor,
        event,
        job.business_id,
        actor_id=job.initiator_user_id,
        workspace_id=job.workspace_id,
    )


def _local_engines(settings: Settings) -> dict[str, dict[str, Any]]:
    """单目录对应当前配置的引擎版本，历史发行可通过版本映射独立部署，每个目录都须核对批准的字节。"""
    inventory = ApprovedEngines(settings)
    engines = {}
    for version in sorted(
        {settings.validation_engine_version, *settings.server_compiler_release_dirs}
    ):
        try:
            engine, _ = inventory.require(version)
        except Problem:
            continue
        if local_release_available(settings, engine):
            engines[version] = engine
    return engines


def _eligible(engine: dict[str, Any]) -> Q:
    """在数据库筛选冻结引擎及本节点支持的数据能力，让队首暂时无法处理的作业不阻塞后续匹配项。"""
    eligible = Q(engine_version=engine["engineVersion"])
    for capability in ("connectedDatasets", "httpDatasets"):
        if not supports_validation(engine, {capability: True}):
            field = f"required_capabilities__{capability}"
            eligible &= Q(**{f"{field}__isnull": True}) | Q(**{field: None})
    return eligible


def _active_compilation(clock: datetime) -> Q:
    """以数据库时钟筛选仍有效的服务端围栏，只把未过期的有效编译分配计入当前工作区和全局容量。"""
    return Q(
        state="RUNNING",
        has_server_compile_expires_at=True,
        server_compile_expires_at_value__gt=clock,
    )


def _waiting_compilation(clock: datetime) -> Q:
    """让符合条件的排队验证和已过期的服务端验证恢复竞争领取，旧围栏不能继续提交成功或失败回执。"""
    return Q(state="QUEUED") | Q(
        state="RUNNING",
        has_server_compilation_id=True,
        has_server_compile_expires_at=True,
        server_compile_expires_at_value__lte=clock,
    )


async def _claim(db: Database, settings: Settings, *, node_id: str | None = None) -> _Claim | None:
    """先探测本机可用引擎，再在安装锁内按当前授权及资格选取验证作业，并为它登记新的编译围栏。"""
    engines = await asyncio.to_thread(_local_engines, settings)
    if not engines:
        return None
    alias = orm_alias(db.settings)
    from srv.execution.models import AttemptRow, JobRow
    from srv.execution.services.candidate_sources_orm import CandidateSources

    def claim() -> _Claim | None:
        """以数据库当前时间核对全局及工作区容量，复核设备尝试、发起人授权和获批引擎后再登记领取。"""
        clock = database_utc(alias)
        jobs = JobRow.objects.using(alias)
        occupied = list(
            jobs.filter(_active_compilation(clock)).values_list("workspace_id", flat=True)[
                : settings.compile_slots
            ]
        )
        if len(occupied) >= settings.compile_slots:
            return None
        available = Q(has_server_compile_preferred_until=False) | Q(
            server_compile_preferred_until__lte=clock
        )
        candidates = (
            jobs.filter(
                kind="VALIDATE",
                has_active_attempt_id=False,
            )
            .exclude(workspace_id__in=occupied)
            .alias(
                engine_version=Cast(
                    KeyTextTransform("engineVersion", "required_capabilities"), CharField()
                )
            )
        )
        order = ["created_at", "business_id"]
        if node_id is not None:
            local = Q(server_compile_preferred_node=node_id)
            available |= local
            candidates = candidates.alias(
                local_priority=Case(
                    When(local & Q(server_compile_preferred_until__gt=clock), then=Value(0)),
                    default=Value(1),
                )
            )
            order.insert(0, "local_priority")
        active_attempts = (
            AttemptRow.objects.using(alias)
            .filter(workspace_id=OuterRef("workspace_id"), job_id=OuterRef("business_id"))
            .exclude(phase="FINISHED")
        )
        eligible = Q()
        for engine in engines.values():
            eligible |= _eligible(engine)
        job = (
            candidates.filter(
                available, eligible, _waiting_compilation(clock), ~Exists(active_attempts)
            )
            .order_by(*order)
            .select_for_update()
            .first()
        )
        if job is None:
            return None

        version = job.required_capabilities["engineVersion"]
        engine = engines[version]
        inventory_hash = sha256(canonical_bytes(engine)).hexdigest()
        try:
            ApprovedEngines(settings).require_validation(
                version, job.required_capabilities, inventory_hash=inventory_hash
            )
        except Problem:
            # 本机探测完成后批准库存仍可能失效，保留当前作业原状态，交由下一轮重新读取最新批准配置。
            return None

        actor = audit_actor()
        compilation_id = str(uuid4())
        current = jobs.filter(pk=job.pk)
        current.update(
            server_compilation_id_value=compilation_id,
            has_server_compilation_id=True,
            server_compile_expires_at_value=clock + _LEASE,
            has_server_compile_expires_at=True,
            server_compile_preferred_node="",
            has_server_compile_preferred_node=False,
            server_compile_preferred_until=ABSENT_TIME,
            has_server_compile_preferred_until=False,
            server_compile_result=None,
            state="RUNNING",
            outcome_value="",
            has_outcome=False,
            wait_reason_value="",
            has_wait_reason=False,
            updated_by=actor,
        )
        try:
            _authorize(alias, job)
            snapshot, connected = _source(CandidateSources(alias, actor, job.workspace_id), job)
        except (Problem, ValueError, KeyError, TypeError) as error:
            code = error.code if isinstance(error, Problem) else "INVALID_COMPILED_SOURCE"
            _finish_job(alias, job, "ERROR", _error_result(code))
            return None
        if not supports_validation(engine, job.required_capabilities):
            # 已把冻结快照补充的协议要求存入同一作业，释放本次编译围栏，让支持该协议的节点再次领取。
            _clear_claim(current)
            return None
        return _Claim(
            job.business_id,
            compilation_id,
            (job.snapshot_hash, job.manifest_hash),
            inventory_hash,
            engine,
            snapshot,
            connected,
        )

    return await run_orm_transaction(alias, claim, lock_installation=True)


async def _finalize(
    db: Database,
    settings: Settings,
    claim: _Claim,
    output: tuple[bytes, dict[str, bytes]] | None,
    error: dict[str, Any] | None,
) -> None:
    """在接纳编译制品和回执前再核对围栏及数据库期限，确认发起者仍有权限且所用引擎仍获批准。"""
    alias = orm_alias(db.settings)
    from srv.execution.services.candidate_sources_orm import CandidateSources

    def finalize() -> None:
        """在安装锁内依当前作业身份和运行结果结算，作业终态、编译回执、制品及审计共用同一个提交。"""
        failure = error
        sources = CandidateSources(alias, audit_actor(), claim.snapshot["workspaceId"])
        job = sources.job(claim.job_id)
        if (
            job.state != "RUNNING"
            or job.server_compilation_id != claim.compilation_id
            or job.server_compile_expires_at is None
            or job.server_compile_expires_at <= database_utc(alias)
        ):
            return
        # 编译器在事务外执行，结算必须重新验证冻结来源、批准库存及发起人权限，防止接受已撤销的结果。
        try:
            if (job.snapshot_hash, job.manifest_hash) != claim.source_digests:
                raise Problem(409, "STALE_SOURCE_HASH", "Frozen validation input changed")
            _authorize(alias, job)
            ApprovedEngines(settings).require_validation(
                claim.snapshot["engineVersion"],
                job.required_capabilities,
                inventory_hash=claim.inventory_hash,
            )
        except Problem as problem:
            failure = _error_result(problem.code)
        if failure is not None or output is None:
            _finish_job(alias, job, "ERROR", failure or _error_result("COMPILATION_FAILED"))
            return
        if not _retain_compilation(alias, job, claim.snapshot, *output):
            # 写入字节可能消耗剩余期限，在签发回执前重读数据库 UTC，到期就回滚本次尚未提交的制品。
            transaction.set_rollback(True, using=alias)
            return
        _finish_job(alias, job, "PASSED")

    await run_orm_transaction(alias, finalize, lock_installation=True)


def _retain_compilation(
    alias: str,
    job: JobRow,
    snapshot: dict[str, Any],
    bundle: bytes,
    files: dict[str, bytes],
) -> bool:
    """把经过内容摘要核验的编译产物写入存储，并以同一事务保存编译结果、来源和可重放回执。"""
    from srv.reports.artifact_orm import store_native_artifact
    from srv.resources.models import ValidationReceiptRow

    actor = audit_actor()
    for path, content in files.items():
        media_type = "text/typescript" if path.endswith(".ts") else "application/octet-stream"
        store_native_artifact(alias, job.workspace_id, content, actor, media_type)
    bundle_hash = store_native_artifact(alias, job.workspace_id, bundle, actor)
    validated_at = database_utc(alias)
    if job.server_compile_expires_at is None or job.server_compile_expires_at <= validated_at:
        return False
    target = snapshot["validationTarget"]
    ValidationReceiptRow.objects.using(alias).create(
        business_id=str(uuid4()),
        workspace_id=job.workspace_id,
        resource_id=target["resourceId"],
        job_id=job.business_id,
        revision=target["revision"],
        source_hash=snapshot["sourceHash"],
        engine_version=snapshot["engineVersion"],
        compiled_bundle_sha256=bundle_hash,
        runtime_id_value="",
        has_runtime_id=False,
        attempt_id_value="",
        has_attempt_id=False,
        server_compilation_id_value=job.server_compilation_id_value,
        has_server_compilation_id=True,
        compiler_trust="MANAGED",
        validated_at=validated_at,
        created_by=actor,
        updated_by=actor,
    )
    return True


def _clear_claim(jobs: QuerySet[JobRow]) -> None:
    """清除调用方已限定的服务端编译围栏及期限，让符合当前资格的作业重回队列等待下一次领取。"""
    jobs.update(
        state="QUEUED",
        server_compile_expires_at_value=ABSENT_TIME,
        has_server_compile_expires_at=False,
        server_compilation_id_value="",
        has_server_compilation_id=False,
        updated_by=audit_actor(),
    )


async def _return_claim(db: Database, claim: _Claim) -> None:
    """以本次持有的围栏标识有条件归还编译分配，已经被接管或结算的作业继续保留其更新结果。"""
    alias = orm_alias(db.settings)
    from srv.execution.models import JobRow

    def release() -> None:
        """在安装锁内按当前作业编号、编译状态和本次围栏条件原子归还，避免覆盖其他工作器的新领取。"""
        _clear_claim(
            JobRow.objects.using(alias).filter(
                _active_compilation(database_utc(alias)),
                business_id=claim.job_id,
                has_server_compilation_id=True,
                server_compilation_id_value=claim.compilation_id,
            )
        )

    await run_orm_transaction(alias, release, lock_installation=True)


async def compile_next(db: Database, settings: Settings, *, node_id: str | None = None) -> bool:
    """领取并编译一个待校验资源，失败写结构化作业终态，等待超时或产物核验失败从不生成可信回执。"""
    with use_audit_actor("SYSTEM:SERVER_COMPILER"):
        claim = await _claim(db, settings, node_id=node_id)
        if claim is None:
            return False
        try:
            return await _compile_claim(db, settings, claim)
        except asyncio.CancelledError:
            # 正常关闭先回收编译子进程再按当前围栏归还领取，数据库不可达时由持久围栏到期后恢复。
            try:
                await _return_claim(db, claim)
            except DatabaseError:
                log("_undef", "compiler.shutdown_claim_pending", level=WARNING)
            raise


async def _compile_claim(db: Database, settings: Settings, claim: _Claim) -> bool:
    """使用现有围栏完成编译和产物核验，本机发行或工具失效时归还该领取，以便其他合格节点再次处理。"""
    output = None
    error = None
    # 耗时编译在数据库事务外执行，进程总超时短于数据库围栏期限，留出核验产物及提交最终回执的时间。
    try:
        async with asyncio.timeout(_BUILD_LIMIT):
            output = await compile_snapshot(
                settings, claim.engine, claim.snapshot, connected=claim.connected
            )
        await asyncio.to_thread(
            verify_compiled_output, claim.snapshot, claim.engine, *output, connected=claim.connected
        )
    except ServerCompileError as problem:
        if not problem.diagnostics and problem.code in {
            "ENGINE_RELEASE_UNAVAILABLE",
            "ENGINE_RELEASE_HASH_MISMATCH",
            "SERVER_COMPILER_NOT_CONFIGURED",
            "SERVER_COMPILER_NODE_REQUIRED",
            "SERVER_COMPILER_TOOL_UNAVAILABLE",
        }:
            await _return_claim(db, claim)
            if problem.code.startswith("SERVER_COMPILER_"):
                raise Problem(503, problem.code, "Server compiler tools are unavailable") from None
            log("_undef", "compiler.release_changed", level=WARNING)
            return False
        error = _error_result(problem.code, problem.diagnostics)
    except Problem as problem:
        error = _error_result(problem.code)
    except TimeoutError:
        error = _error_result("SERVER_COMPILATION_TIMEOUT")
    except (OSError, ValueError, KeyError, TypeError):
        log("_undef", "compiler.output_unavailable", level=WARNING)
        error = _error_result("INVALID_COMPILED_BUNDLE")
    await _finalize(db, settings, claim, output, error)
    return True


def _tool_paths(settings: Settings) -> tuple[str | None, ...]:
    """集中读取独立和内置入口共用的 Node、npm、tsx 路径，保留缺省值供启动时统一检查。"""
    return (
        settings.server_compiler_node_path,
        settings.server_compiler_npm_cli_path,
        settings.server_compiler_tsx_path,
    )


def _check_compiler(settings: Settings) -> None:
    """领取作业前检查本机是否具有批准发行，并拒绝缺失、相对路径或指向非普通文件的任一编译工具配置。"""
    if not _local_engines(settings) or any(
        not path or not Path(path).is_absolute() or not Path(path).is_file()
        for path in _tool_paths(settings)
    ):
        raise Problem(
            503, "SERVER_COMPILER_NOT_CONFIGURED", "Server compiler paths are unavailable"
        )


async def _queue_observation(db: Database) -> dict[str, int]:
    """在数据库以同一时刻汇总活跃围栏、队列深度、最久等待和受工作区限额约束的排队作业数量。"""
    alias = orm_alias(db.settings)
    from srv.execution.models import JobRow

    def observe() -> dict[str, int]:
        """使用同一事务的数据库时钟和工作区分组计算队列指标，使数量、等待时间及容量范围保持一致。"""
        clock = database_utc(alias)
        active, waiting = _active_compilation(clock), _waiting_compilation(clock)
        groups = (
            JobRow.objects.using(alias)
            .filter(active | waiting, kind="VALIDATE", has_active_attempt_id=False)
            .values("workspace_id")
            .annotate(
                active=Count("pk", filter=active),
                backlog=Count("pk", filter=waiting),
                oldest=Min("created_at", filter=waiting),
            )
        )
        total = groups.aggregate(
            occupied=Sum("active"),
            queued=Sum("backlog"),
            oldest_queued=Min("oldest"),
            blocked=Sum(
                Case(When(active__gt=0, then=F("backlog")), default=0, output_field=IntegerField())
            ),
        )
        oldest = total["oldest_queued"]
        return {
            "active": int(total["occupied"] or 0),
            "backlog": int(total["queued"] or 0),
            "oldest_wait_seconds": max(0, int((clock - oldest).total_seconds())) if oldest else 0,
            "workspace_limited": int(total["blocked"] or 0),
        }

    return await run_orm_transaction(alias, observe)


async def _observe_compiler(db: Database, settings: Settings, local: LocalCompiler) -> None:
    """每个进程用一个观察任务检查工具、已配置发行和队列，常驻采样可在没有新作业时检测故障和修复。"""
    while True:
        tools_ready = await compiler_tools_ready(settings)
        engines = await asyncio.to_thread(_local_engines, settings)
        releases_ready = bool(engines) and local.versions <= engines.keys()
        queue = {}
        try:
            async with asyncio.timeout(3):
                queue = await _queue_observation(db)
        except (DatabaseError, TimeoutError):
            pass
        alive = sum(not task.done() for task in local.workers)
        healthy = bool(queue) and tools_ready and releases_ready and alive == len(local.wakeups)
        local.healthy_until = monotonic() + 3 * _OBSERVE_INTERVAL if healthy else 0
        log(
            "_undef",
            "compiler.health",
            level=NOTICE if healthy else WARNING,
            workers=len(local.wakeups),
            workers_alive=alive,
            tools_ready=tools_ready,
            releases_ready=releases_ready,
            queue_ready=bool(queue),
            global_limit=settings.compile_slots,
            **queue,
        )
        await asyncio.sleep(_OBSERVE_INTERVAL)


@asynccontextmanager
async def embedded_compilers(db: Database, settings: Settings) -> AsyncIterator[None]:
    """为配置本机编译器的 Web 或 MCP 服务装配进程内 Worker 并随服务回收。"""
    if not (
        settings.server_compiler_release_dir
        or settings.server_compiler_release_dirs
        or any(_tool_paths(settings))
    ):
        yield
        return
    await asyncio.to_thread(_check_compiler, settings)
    local = LocalCompiler(settings)
    previous = db.local_compiler
    db.local_compiler = local
    stop = asyncio.Event()
    try:
        async with asyncio.TaskGroup() as group:
            local.workers = [
                group.create_task(
                    serve_compiler(
                        db, settings, stop, once=False, node_id=local.node_id, wakeup=wakeup
                    )
                )
                for wakeup in local.wakeups
            ]
            observer = group.create_task(_observe_compiler(db, settings, local))
            log("_undef", "compiler.embedded_started", workers=len(local.workers))
            try:
                yield
            finally:
                stop.set()
                observer.cancel()
                for worker in local.workers:
                    worker.cancel()
    finally:
        db.local_compiler = previous


async def serve_compiler(
    db: Database,
    settings: Settings,
    stop: asyncio.Event,
    *,
    once: bool,
    node_id: str | None = None,
    wakeup: asyncio.Event | None = None,
) -> None:
    """同时使用本机提交唤醒和持久队列轮询，保证无通知的历史任务、已过期预留及已过期围栏仍可被领取。"""
    if node_id is None:
        await asyncio.to_thread(_check_compiler, settings)
    retry_pause = _IDLE_POLL
    while not stop.is_set():
        if wakeup is not None:
            wakeup.clear()
        signal = wakeup if wakeup is not None else stop
        with use_trace(new_trace()):
            try:
                processed = await compile_next(db, settings, node_id=node_id)
            except DatabaseError as error:
                cause = error.__cause__ or error
                if once or not cause.args or cause.args[0] not in _TRANSIENT_MYSQL_ERRORS:
                    raise
                # 未确认提交的领取会自然到期，已提交的回执则由终态拦住后续重试，重连不主动重放旧围栏。
                log("_undef", "compiler.database_unavailable", level=WARNING)
                delay = retry_pause
                retry_pause = min(retry_pause * 2, _MAX_DB_RETRY)
                signal = stop
            except Problem as problem:
                if node_id is None or problem.status != 503:
                    raise
                log("_undef", "compiler.tools_unavailable", level=WARNING, code=problem.code)
                delay = retry_pause
                retry_pause = min(retry_pause * 2, _MAX_DB_RETRY)
                signal = stop
            else:
                if once:
                    return
                retry_pause = _IDLE_POLL
                if processed:
                    continue
                delay = _IDLE_POLL
        try:
            await asyncio.wait_for(signal.wait(), timeout=delay)
        except TimeoutError:
            continue
