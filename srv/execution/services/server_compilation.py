"""The node-local Worker processes frozen validation jobs.

Short transactions claim and verify receipts, and Node compilation runs in an independent
subprocess. Database deadlines and the independent fence authorize only the current server
compilation result; historical device attempts keep their original independent receipt path.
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
from srv.execution.services.compilation_provenance import validation_receipt_fields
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
# Each error code corresponds to a MySQL connection loss, deadlock, or lock-wait timeout; missing
# migrations and permission configuration failures are not hidden during polling.
_TRANSIENT_MYSQL_ERRORS = (1205, 1213, 2002, 2003, 2006, 2013, 2055)


@dataclass(frozen=True)
class _Claim:
    """After claiming, carry the immutable input read from the database with the fence to the compilation process.

    Write-back still rechecks the persistent job and approved inventory.
    """

    job_id: str
    compilation_id: str
    source_digests: tuple[str, str]
    inventory_hash: str
    engine: dict[str, Any]
    snapshot: dict[str, Any]
    connected: bool


def _invalid_output(message: str) -> Problem:
    """Group compilation artifact verification failures under a stable problem code.

    Show locatable fixed descriptions without returning raw compiler exceptions.
    """
    return Problem(409, "INVALID_COMPILED_BUNDLE", message)


def verify_compiled_output(
    snapshot: dict[str, Any],
    engine: dict[str, Any],
    bundle_bytes: bytes,
    files: dict[str, bytes],
    *,
    connected: bool,
) -> None:
    """Check actual compilation bytes, the fixed inventory, and the frozen entry.

    Every descriptor member must have its digest and length verified before a receipt is issued.
    """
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

    # Paths in the descriptor are not filesystem read requests; they can only match same-named
    # files and actual bytes the compilation bridge has safely read and returned.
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

    # The entry must exactly match the server-frozen CASE version; zero-entry output is kept only as
    # a resource validation artifact.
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

    # The sidecar of an executable entry omits the temporary validation target; the connected
    # projection is derived from the same frozen document and cannot be replaced by a
    # client-declared snapshot.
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


def _authorize_plan_validation(alias: str, job: JobRow) -> None:
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.services.run_access_orm import execution_bearer, require_plan

    # pylint: disable-next=import-outside-toplevel
    from srv.workspaces.models import ServiceTokenRow, WorkspaceRow

    plan_id = job.required_capabilities.get("revalidationPlanId")
    if not isinstance(plan_id, str):
        raise Problem(403, "REQUESTER_REVOKED", "Current plan scope required")
    workspace = WorkspaceRow.objects.using(alias).filter(business_id=job.workspace_id).first()
    if workspace is None:
        raise Problem(403, "REQUESTER_REVOKED", "Workspace is unavailable")
    principal = execution_bearer(
        alias,
        ServiceTokenRow.objects.using(alias).filter(business_id=job.requester_service_token_id),
    )
    require_plan(alias, workspace, principal, plan_id, "trigger")


def _authorize(alias: str, job: JobRow) -> None:
    """Both claim and acceptance recheck the current initiator's space permission.

    Plan-compatible revalidation follows the independent service principal's authorization rules.
    """
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.accounts.models import EmployeeRow

    # Load resource rows only after the Django application registry is ready.
    from srv.resources.models import ResourceRow  # pylint: disable=import-outside-toplevel

    # pylint: disable-next=import-outside-toplevel
    from srv.workspaces.services.access_orm import member_workspaces, workspace_actor

    try:
        if job.has_requester_service_token_id:
            _authorize_plan_validation(alias, job)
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
        # A change in the original requester's permission ends only the validation holding the
        # current fence; an operator who later gains permission can still explicitly submit a new
        # validation of the same revision.
        raise Problem(
            403, "REQUESTER_REVOKED", "Validation requester authorization is inactive"
        ) from None


def _source(sources: CandidateSources, job: JobRow) -> tuple[dict[str, Any], bool]:
    """Check the frozen source and manifest digest, workspace, resource, revision, and engine.

    After validation passes under the original protocol, complete the historical validation job's
    connected projection.
    """
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.reports.artifact_orm import read_native_artifact

    def artifact(digest: str) -> bytes:
        """Read frozen bytes by the pending job's workspace and digest while verifying actual content.

        An identical digest in another workspace must not be misused.
        """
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
    # The manifest must fully match the original protocol's frozen input before a not-yet-executed
    # historical validation can be upgraded, preventing a corrupted source from being rewritten as a
    # trusted projection.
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
    """Keep the compiler's safe structured diagnostics and error codes.

    Out-of-bounds or contract-violating values never enter job responses or audit records.
    """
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
    """End this compilation fence and write the original initiator's audit in the same installation transaction.

    Terminal state and responsible principal persist together.
    """
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.models import JobRow

    # pylint: disable-next=import-outside-toplevel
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
    """A single directory corresponds to the current configured engine version.

    Historical releases may deploy independently through version mapping, and every directory must
    verify approved bytes.
    """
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
    """Filter in the database by frozen engine and data capabilities this node supports.

    Jobs the queue head temporarily cannot process do not block later matches.
    """
    eligible = Q(engine_version=engine["engineVersion"])
    for capability in ("connectedDatasets", "httpDatasets"):
        if not supports_validation(engine, {capability: True}):
            field = f"required_capabilities__{capability}"
            eligible &= Q(**{f"{field}__isnull": True}) | Q(**{field: None})
    return eligible


def _active_compilation(clock: datetime) -> Q:
    """Use the database clock to filter still-valid server fences.

    Only unexpired valid compilation allocations count toward current workspace and global capacity.
    """
    return Q(
        state="RUNNING",
        has_server_compile_expires_at=True,
        server_compile_expires_at_value__gt=clock,
    )


def _waiting_compilation(clock: datetime) -> Q:
    """Let eligible queued validations and expired server validations compete for claims again.

    An old fence can no longer submit success or failure receipts.
    """
    return Q(state="QUEUED") | Q(
        state="RUNNING",
        has_server_compilation_id=True,
        has_server_compile_expires_at=True,
        server_compile_expires_at_value__lte=clock,
    )


def _next_validation(
    jobs: QuerySet[JobRow],
    clock: datetime,
    slots: int,
    node_id: str | None,
    engines: dict[str, dict[str, Any]],
) -> JobRow | None:
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.models import AttemptRow

    occupied = list(
        jobs.filter(_active_compilation(clock)).values_list("workspace_id", flat=True)[:slots]
    )
    if len(occupied) >= slots:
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
        AttemptRow.objects.using(jobs.db)
        .filter(workspace_id=OuterRef("workspace_id"), job_id=OuterRef("business_id"))
        .exclude(phase="FINISHED")
    )
    eligible = Q()
    for engine in engines.values():
        eligible |= _eligible(engine)
    return (
        candidates.filter(
            available, eligible, _waiting_compilation(clock), ~Exists(active_attempts)
        )
        .order_by(*order)
        .select_for_update()
        .first()
    )


async def _claim(db: Database, settings: Settings, *, node_id: str | None = None) -> _Claim | None:
    """First probe locally available engines before selecting a validation job.

    Then select a validation job by current authorization and eligibility under the installation
    lock, and register a new compilation fence for it.
    """
    engines = await asyncio.to_thread(_local_engines, settings)
    if not engines:
        return None
    alias = orm_alias(db.settings)
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.models import JobRow

    # pylint: disable-next=import-outside-toplevel
    from srv.execution.services.candidate_sources_orm import CandidateSources

    def claim() -> _Claim | None:
        """Check global and workspace capacity against the database's current time.

        Recheck the device attempt, initiator authorization, and approved engine before registering the
        claim.
        """
        clock = database_utc(alias)
        jobs = JobRow.objects.using(alias)
        job = _next_validation(jobs, clock, settings.compile_slots, node_id, engines)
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
            # The approved inventory may still become invalid after local probing; keep the
            # current job state and let the next round reread the latest approved configuration.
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
            # Store the protocol requirements added by the frozen snapshot in the same job, release
            # this compilation fence, and let a node supporting the protocol claim it again.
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
    """Before accepting the compilation artifact and receipt, recheck the fence and database deadline.

    Confirm the initiator still has permission and the engine used is still approved.
    """
    alias = orm_alias(db.settings)
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.services.candidate_sources_orm import CandidateSources

    def finalize() -> None:
        """Settle under the installation lock by current job identity and run result.

        Job terminal state, compilation receipt, artifact, and audit share the same commit.
        """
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
        # Compilation runs outside the transaction; settlement must reverify the frozen source,
        # approved inventory, and initiator permission to prevent accepting a revoked result.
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
            # Writing bytes may consume the remaining deadline; reread database UTC before issuing
            # the receipt and roll back this uncommitted artifact once expired.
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
    """Write digest-verified compilation output to storage.

    The same transaction saves the compilation result, source, and replayable receipt.
    """
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.reports.artifact_orm import store_native_artifact

    # Load resource rows only after the Django application registry is ready.
    from srv.resources.models import ValidationReceiptRow  # pylint: disable=import-outside-toplevel

    actor = audit_actor()
    for path, content in files.items():
        media_type = "text/typescript" if path.endswith(".ts") else "application/octet-stream"
        store_native_artifact(alias, job.workspace_id, content, actor, media_type)
    bundle_hash = store_native_artifact(alias, job.workspace_id, bundle, actor)
    validated_at = database_utc(alias)
    if job.server_compile_expires_at is None or job.server_compile_expires_at <= validated_at:
        return False
    ValidationReceiptRow.objects.using(alias).create(
        **validation_receipt_fields(job, snapshot, bundle_hash),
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
    """Clear the caller-scoped server compilation fence and deadline.

    Jobs eligible under current rules return to the queue for the next claim.
    """
    jobs.update(
        state="QUEUED",
        server_compile_expires_at_value=ABSENT_TIME,
        has_server_compile_expires_at=False,
        server_compilation_id_value="",
        has_server_compilation_id=False,
        updated_by=audit_actor(),
    )


async def _return_claim(db: Database, claim: _Claim) -> None:
    """Conditionally return the compilation allocation using the fence ID held this time.

    Jobs already taken over or settled keep their updated result.
    """
    alias = orm_alias(db.settings)
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.models import JobRow

    def release() -> None:
        """Atomically return under the installation lock by current job ID, compilation state, and this fence.

        Another worker's new claim is not overwritten.
        """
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
    """Claim and compile one resource awaiting validation.

    Failure writes a structured job terminal state; wait timeout or artifact verification failure
    never produces a trusted receipt.
    """
    with use_audit_actor("SYSTEM:SERVER_COMPILER"):
        claim = await _claim(db, settings, node_id=node_id)
        if claim is None:
            return False
        try:
            return await _compile_claim(db, settings, claim)
        except asyncio.CancelledError:
            # Normal shutdown reclaims the compilation child before returning the claim under the
            # current fence; when the database is unreachable, the persistent fence expiry recovers.
            try:
                await _return_claim(db, claim)
            except DatabaseError:
                log("_undef", "compiler.shutdown_claim_pending", level=WARNING)
            raise


async def _compile_claim(db: Database, settings: Settings, claim: _Claim) -> bool:
    """Complete compilation and artifact verification with the existing fence.

    When the local release or tool fails, return the claim for another eligible node to process.
    """
    output = None
    error = None
    # Long compilation runs outside the database transaction; the overall process timeout is shorter
    # than the database fence deadline, leaving time to verify artifacts and commit the final
    # receipt.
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
    """Centrally read the Node, npm, and tsx paths shared by standalone and built-in entry points.

    Defaults are retained for uniform startup checks.
    """
    return (
        settings.server_compiler_node_path,
        settings.server_compiler_npm_cli_path,
        settings.server_compiler_tsx_path,
    )


def _check_compiler(settings: Settings) -> None:
    """Before claiming a job, check that the local machine has the approved release.

    Reject any compiler tool configuration that is missing, relative, or points at a non-regular
    file.
    """
    if not _local_engines(settings) or any(
        not path or not Path(path).is_absolute() or not Path(path).is_file()
        for path in _tool_paths(settings)
    ):
        raise Problem(
            503, "SERVER_COMPILER_NOT_CONFIGURED", "Server compiler paths are unavailable"
        )


async def _queue_observation(db: Database) -> dict[str, int]:
    """Aggregate active fences, queue depth, longest wait, and workspace-limited queued counts.

    The aggregation uses one database instant.
    """
    alias = orm_alias(db.settings)
    # CLI and MCP load the worker before Django registers its models.
    # pylint: disable-next=import-outside-toplevel
    from srv.execution.models import JobRow

    def observe() -> dict[str, int]:
        """Compute queue metrics with the same transaction's database clock and workspace grouping.

        Counts, wait times, and capacity scope stay consistent.
        """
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
    """Each process uses one observation task to check tools, configured releases, and the queue.

    Resident sampling detects failures and repairs even without new jobs.
    """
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
    """Assemble an in-process Worker for a Web or MCP service with a local compiler.

    It is reclaimed with the service.
    """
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


# The CLI once-mode and embedded worker slots share this lifecycle entry point.
async def serve_compiler(  # pylint: disable=too-many-arguments
    db: Database,
    settings: Settings,
    stop: asyncio.Event,
    *,
    once: bool,
    node_id: str | None = None,
    wakeup: asyncio.Event | None = None,
) -> None:
    """Use both local commit wakeups and persistent queue polling.

    Historical jobs without notification, expired reservations, and expired fences can still be
    claimed.
    """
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
                # Unconfirmed claims expire naturally; committed receipts are blocked from later
                # retries by their terminal state, and reconnection does not actively replay old
                # fences.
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
