"""Observe a bounded, redacted projection correlated to a frozen online test attempt."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
import json
from typing import TYPE_CHECKING, Any, TypedDict, Unpack
from uuid import uuid4

from django.db.models import OuterRef, Q, QuerySet, Subquery
from jsonschema import ValidationError

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.core.clock import now, stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.execution.models import AttemptRow, CaseExecutionRow, JobRow, RunRow
from srv.execution.services.run_queries_orm import get_workspace_run
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc, run_orm_transaction
from srv.quality import database_reader
from srv.quality.evidence_connections import (
    Connection,
    connection_row,
    connection_rows,
    open_connection,
)
from srv.quality.models import DatabaseEvidenceRow, EvidenceConnectionRow
from srv.reports.artifact_orm import read_native_artifact
from srv.reports.services.run_report_orm import RunReport
from srv.resources.datasets.services.connected_datasets import (
    FrozenDatasetCase,
    frozen_execution_row,
)
from srv.resources.models import ResourceVersionRow
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import authorize_workspace_member, workspace_actor

if TYPE_CHECKING:
    from srv.config.settings import Settings


def _authorize(
    alias: str, workspace: str, employee: str, *, query: bool = False, automatic: bool = False
) -> WorkspaceRow:
    current = authorize_workspace_member(alias, employee, workspace, write=query)
    actor = workspace_actor(employee, current)
    permissions = [Permission.VIEW_DATABASE_EVIDENCE]
    if query:
        permissions.append(Permission.QUERY_DATABASE_EVIDENCE)
    if automatic:
        permissions.append(Permission.AUTO_DATABASE_EVIDENCE)
    for permission in permissions:
        Authorization.require(actor, WorkspaceScope(workspace), permission)
    return current


def _retained_run(alias: str, workspace: WorkspaceRow, run_id: str, threshold: datetime) -> RunRow:
    run = get_workspace_run(alias, workspace.business_id, run_id)
    if run.state == "FINISHED" and run.created_at < threshold:
        raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
    RunReport(alias, workspace, run).check_bounds()
    return run


def _attempts(alias: str, workspace: str, run: str, case: str | None) -> QuerySet[Any]:
    jobs = JobRow.objects.using(alias).filter(
        workspace_id=workspace, run_id=run, has_run_id=True, has_case_execution_id=True, kind="TEST"
    )
    if case is not None:
        jobs = jobs.filter(case_execution_id=case)
    job = jobs.filter(business_id=OuterRef("job_id"))
    return (
        AttemptRow.objects.using(alias)
        .filter(workspace_id=workspace, job_id__in=jobs.values("business_id"))
        .annotate(
            case_id=Subquery(job.values("case_execution_id")[:1]),
            capabilities=Subquery(job.values("required_capabilities")[:1]),
        )
    )


def _serialize(row: DatabaseEvidenceRow, *, include_observed_at: bool) -> dict[str, Any]:
    snapshot = {
        "snapshotId": row.business_id,
        "runId": row.run_id,
        "attemptId": row.attempt_id,
        "connectionId": row.connection_id,
        "connectionRevision": row.connection_revision,
        "createdAt": stamp(row.created_at),
        **row.result,
    }
    # Older clients validate responses against a closed JSON schema.
    if not include_observed_at:
        snapshot.pop("observedAt", None)
    return snapshot


class EvidenceScope(TypedDict, total=False):
    """Limit observations to a specific execution or a single attempt on request."""

    case_execution_id: str | None
    attempt_id: str | None


def database_evidence(
    alias: str,
    workspace_id: str,
    run_id: str,
    employee_id: str,
    *,
    settings: "Settings",
    include_observed_at: bool = False,
    **filters: Unpack[EvidenceScope],
) -> dict[str, Any]:
    """Project the latest observations and eligible plans, optionally scoped to one failed case."""
    workspace = _authorize(alias, workspace_id, employee_id)
    threshold = database_utc(alias) - timedelta(days=settings.metadata_retention_days)
    run = _retained_run(alias, workspace, run_id, threshold)
    if run.source == "OFFLINE_IMPORT":
        return {"items": [], "plans": []}
    attempts = _attempts(alias, workspace_id, run.business_id, filters.get("case_execution_id"))
    if filters.get("attempt_id") is not None:
        attempts = attempts.filter(business_id=filters["attempt_id"])
    sources = list(
        connection_rows(alias, workspace_id)
        .filter(kind="DATABASE", enabled=True)
        .only("business_id", "revision", "configuration")
    )

    snapshots = DatabaseEvidenceRow.objects.using(alias).filter(
        workspace_id=workspace_id,
        run_id=run.business_id,
        attempt_id__in=attempts.values("business_id"),
        deleted=False,
        result__has_key="outcome",
        created_at__gte=threshold,
    )
    # A connection revision may tighten masking or withdraw an object. Apply it before limiting results.
    current = Q(pk__in=[])
    for source in sources:
        current |= Q(connection_id=source.business_id, connection_revision=source.revision)
    items = [
        _serialize(row, include_observed_at=include_observed_at)
        for row in snapshots.filter(current).order_by("-id")[:25]
    ]
    return {"items": items, "plans": _eligible_plans(alias, workspace_id, attempts, sources)}


def _eligible_plans(
    alias: str,
    workspace_id: str,
    attempts: QuerySet[AttemptRow],
    sources: list[EvidenceConnectionRow],
) -> list[dict[str, Any]]:
    """Match enabled connections only to the environment frozen on each candidate attempt."""
    candidates = (
        list(attempts.order_by("-id").values("business_id", "capabilities")[:32]) if sources else []
    )
    version_ids = {item["capabilities"].get("environmentVersionId") for item in candidates}
    versions = dict(
        ResourceVersionRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            kind="ENVIRONMENT",
            business_id__in=version_ids,
        )
        .values_list("business_id", "resource_id")
    )
    plans = []
    for item in candidates:
        for source in sources:
            config = source.configuration
            if config["environmentId"] != versions.get(
                item["capabilities"].get("environmentVersionId")
            ):
                continue
            for obj in config["objects"]:
                rules = [r["name"] for r in config["rules"] if r["object"] == obj["name"]]
                if rules or config["allowExploration"]:
                    plans.append(
                        {
                            "attemptId": item["business_id"],
                            "connectionId": source.business_id,
                            "connectionRevision": source.revision,
                            "object": obj["name"],
                            "rules": rules,
                            "allowExploration": config["allowExploration"],
                        }
                    )
                    if len(plans) == 64:
                        return plans
    return plans


def correlation_value(
    key: str, run: str, attempt: str, case: str, frozen: dict[str, Any]
) -> str | None:
    """Use exact execution identifiers or a single unambiguous value from frozen input."""
    identities = {
        "runid": run,
        "run_id": run,
        "attemptid": attempt,
        "attempt_id": attempt,
        "caseexecutionid": case,
        "case_execution_id": case,
    }
    if key.casefold() in identities:
        return identities[key.casefold()]
    row = frozen.get("dataRow") or {}
    values = [
        source[key]
        for source in (frozen.get("variables") or {}, row.get("values") or {})
        if key in source
    ]
    if not values or any(type(value) not in (str, int) for value in values):
        return None
    candidates = {str(value) for value in values}
    value = candidates.pop()
    return value if not candidates and value.strip() and len(value.encode()) <= 256 else None


def _policy(
    source: EvidenceConnectionRow, change: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    config = source.configuration
    obj = next((o for o in config["objects"] if o["name"] == change["object"]), None)
    rule = next(
        (
            r
            for r in config["rules"]
            if r["object"] == change["object"] and r["name"] == change.get("rule")
        ),
        None,
    )
    if obj is None or (rule is None and ("rule" in change or not config["allowExploration"])):
        raise Problem(
            403, "DATABASE_POLICY_DENIED", "Database evidence query is outside the approved policy"
        )
    return obj, rule


def _outcome(
    rule: dict[str, Any] | None, rows: list[dict[str, Any]], truncated: bool, redacted: bool = False
) -> str:
    if not rows or truncated:
        return "UNVERIFIABLE"
    if rule is None:
        return "OBSERVATION"
    # A named check projects only its rule field. An altered value cannot support a verdict.
    if redacted or len(rows) != 1 or rows[0].get(rule["field"]) is None:
        return "UNVERIFIABLE"
    return "SUPPORTED" if rows[0][rule["field"]] == rule["expected"] else "INCONSISTENT"


@dataclass(frozen=True, repr=False)
class _Query:
    connection: Connection
    object_name: str
    fields: list[str]
    rule: dict[str, Any] | None
    value: str | None
    snapshot: str
    fence: str


@dataclass(frozen=True)
class _ScopedAttempt:
    """An execution attempt with case and job annotations from the scoped query."""

    business_id: str
    snapshot_hash: str
    case_id: str
    capabilities: dict[str, Any]


@dataclass(frozen=True, repr=False)
class EvidenceAccess:
    """Recheck the initiating employee's authorization before and after an external query."""

    employee_id: str
    authorize: Callable[[], object]
    refresh: Callable[[], Awaitable[None]] | None = None


@dataclass(frozen=True, repr=False)
class Verification:
    """Keep the original caller and authorized execution together across external reads."""

    alias: str
    settings: "Settings"
    workspace_id: str
    run_id: str
    access: EvidenceAccess
    automatic: bool = False
    case_execution_id: str | None = None


def _verification_scope(
    context: Verification, change: dict[str, Any]
) -> tuple[_ScopedAttempt, EvidenceConnectionRow]:
    """Revalidate membership, grant, source and environment under the installation lock."""
    context.access.authorize()
    workspace = _authorize(
        context.alias,
        context.workspace_id,
        context.access.employee_id,
        query=True,
        automatic=context.automatic,
    )
    threshold = database_utc(context.alias) - timedelta(
        days=context.settings.metadata_retention_days
    )
    run = _retained_run(context.alias, workspace, context.run_id, threshold)
    attempt = (
        _attempts(context.alias, context.workspace_id, run.business_id, context.case_execution_id)
        .filter(business_id=change["attemptId"])
        .first()
    )
    source = connection_row(context.alias, context.workspace_id, change["connectionId"])
    if (
        not attempt
        or run.source == "OFFLINE_IMPORT"
        or source.kind != "DATABASE"
        or not source.enabled
    ):
        raise Problem(
            409,
            "DATABASE_SCOPE_UNAVAILABLE",
            "Database evidence source or online attempt unavailable",
        )
    if "connectionRevision" in change and change["connectionRevision"] != source.revision:
        raise Problem(409, "DATABASE_REQUEST_CONFLICT", "Refresh the changed database plan")
    env = attempt.capabilities.get("environmentVersionId")
    if (
        not ResourceVersionRow.objects.using(context.alias)
        .filter(
            workspace_id=context.workspace_id,
            kind="ENVIRONMENT",
            business_id=env,
            resource_id=source.configuration["environmentId"],
        )
        .exists()
    ):
        raise Problem(
            409,
            "DATABASE_ENVIRONMENT_MISMATCH",
            "Database source belongs to another environment",
        )
    return (
        _ScopedAttempt(
            attempt.business_id, attempt.snapshot_hash, attempt.case_id, attempt.capabilities
        ),
        source,
    )


def _lookup_value(context: Verification, attempt: _ScopedAttempt, key: str) -> str | None:
    """Read only the original snapshot and the exact case source bound to this run."""
    frozen = json.loads(
        read_native_artifact(context.alias, context.workspace_id, attempt.snapshot_hash).content
    )
    if (
        frozen.get("workspaceId"),
        frozen.get("runId"),
        frozen.get("caseExecutionId"),
        frozen.get("environmentVersionId"),
    ) != (
        context.workspace_id,
        context.run_id,
        attempt.case_id,
        attempt.capabilities.get("environmentVersionId"),
    ):
        raise Problem(409, "DATABASE_SCOPE_UNAVAILABLE", "Frozen execution scope is inconsistent")
    if frozen.get("schemaVersion") == "2.0" and frozen.get("selectedRow"):
        case = (
            CaseExecutionRow.objects.using(context.alias)
            .filter(
                workspace_id=context.workspace_id,
                run_id=context.run_id,
                business_id=attempt.case_id,
            )
            .only("case_version_id", "source_snapshot_hash")
            .first()
        )
        if case is None:
            raise Problem(409, "DATABASE_SCOPE_UNAVAILABLE", "Frozen case unavailable")
        binding = FrozenDatasetCase(
            attempt.case_id,
            context.workspace_id,
            context.run_id,
            case.case_version_id,
            case.source_snapshot_hash,
        )
        source = read_native_artifact(
            context.alias, context.workspace_id, binding.source_snapshot_hash
        )
        frozen["dataRow"] = frozen_execution_row(json.loads(source.content), frozen, binding)
    return correlation_value(key, context.run_id, attempt.business_id, attempt.case_id, frozen)


def _reserve(
    context: Verification, change: dict[str, Any], actor: str, fingerprint: str
) -> _Query | dict[str, Any]:
    """Replay a completed observation or fence a new query under the installation lock."""
    attempt, source = _verification_scope(context, change)
    obj, rule = _policy(source, change)
    requests = DatabaseEvidenceRow.objects.using(context.alias)
    receipt = requests.filter(
        workspace_id=context.workspace_id, created_by=actor, request_id=change["requestId"]
    ).first()
    observed = database_utc(context.alias)
    if receipt:
        if receipt.request_hash != fingerprint or receipt.connection_revision != source.revision:
            raise Problem(
                409,
                "DATABASE_REQUEST_CONFLICT",
                "Evidence request identity or source revision changed",
            )
        if "outcome" in receipt.result:
            if receipt.created_at < observed - timedelta(
                days=context.settings.metadata_retention_days
            ):
                raise Problem(410, "REPORT_EXPIRED", "Evidence retention has expired")
            return _serialize(receipt, include_observed_at="connectionRevision" in change)
        if receipt.updated_at > observed - timedelta(minutes=2):
            raise Problem(
                409, "DATABASE_QUERY_IN_PROGRESS", "The evidence request is already running"
            )
    value = _lookup_value(context, attempt, obj["key"])
    fence = str(uuid4())
    if receipt is None:
        receipt = requests.create(
            business_id=str(uuid4()),
            workspace_id=context.workspace_id,
            run_id=context.run_id,
            attempt_id=attempt.business_id,
            connection_id=source.business_id,
            connection_revision=source.revision,
            request_id=change["requestId"],
            request_hash=fingerprint,
            result={"fence": fence},
            created_by=actor,
            updated_by=actor,
        )
    else:
        requests.filter(pk=receipt.pk).update(result={"fence": fence}, updated_at=observed)
    return _Query(
        open_connection(context.settings, source),
        obj["name"],
        [rule["field"]] if rule else obj["fields"],
        rule,
        value,
        receipt.business_id,
        fence,
    )


async def verify_database_evidence(context: Verification, change: dict[str, Any]) -> dict[str, Any]:
    """Fence one read per employee request and settle only after rechecking the original authorization."""
    try:
        strict = context.automatic or "connectionRevision" in change
        validate_api("DatabaseEvidenceVerifyV2" if strict else "DatabaseEvidenceVerify", change)
        fingerprint = sha256(
            canonical_bytes([context.run_id, context.case_execution_id, context.automatic, change])
        ).hexdigest()
    except (ValueError, ValidationError):
        raise Problem(400, "INVALID_REQUEST", "Invalid database evidence query") from None
    actor = f"USER:{context.access.employee_id}"

    query = await run_orm_transaction(
        context.alias,
        lambda: _reserve(context, change, actor, fingerprint),
        lock_installation=True,
        read_committed=True,
    )
    if isinstance(query, dict):
        return query

    def abandon() -> None:
        DatabaseEvidenceRow.objects.using(context.alias).filter(
            workspace_id=context.workspace_id,
            business_id=query.snapshot,
            result__fence=query.fence,
        ).delete()

    def settle() -> dict[str, Any]:
        _, source = _verification_scope(context, change)
        record = DatabaseEvidenceRow.objects.using(context.alias).get(
            business_id=query.snapshot, workspace_id=context.workspace_id
        )
        if (
            source.revision != query.connection.revision
            or record.result.get("fence") != query.fence
        ):
            raise Problem(
                409, "DATABASE_REQUEST_CONFLICT", "Evidence request or source revision changed"
            )
        record.result = {
            "object": query.object_name,
            "rule": change.get("rule"),
            "rows": rows,
            "truncated": truncated,
            "outcome": _outcome(query.rule, rows, truncated, redacted),
            **({"observedAt": stamp(observed_at)} if observed_at else {}),
        }
        record.save(using=context.alias, update_fields=["result"])
        record_domain_audit(
            context.alias,
            actor,
            "quality.database_evidence.verified",
            record.business_id,
            actor_id=context.access.employee_id,
            workspace_id=context.workspace_id,
        )
        return _serialize(record, include_observed_at=strict)

    rows: list[dict[str, Any]] = []
    truncated = False
    redacted = False
    observed_at = None
    settled = False
    try:
        if query.value is not None:
            try:
                read = await database_reader.read_database_evidence(
                    context.settings,
                    query.connection.configuration,
                    query.connection.secret,
                    query.object_name,
                    query.value,
                    query.fields,
                )
            except database_reader.DatabaseEvidenceError:
                pass
            except ValueError:
                raise Problem(
                    409, "DATABASE_SCOPE_UNAVAILABLE", "Database source is no longer approved"
                ) from None
            else:
                observed_at = now()
                rows, truncated = read["rows"], read["truncated"]
                redacted = read.get("redacted", False)
        if context.access.refresh is not None:
            await context.access.refresh()
        result = await run_orm_transaction(
            context.alias, settle, lock_installation=True, read_committed=True
        )
        settled = True
        return result
    finally:
        if not settled:
            await run_orm_transaction(
                context.alias, abandon, lock_installation=True, read_committed=True
            )
