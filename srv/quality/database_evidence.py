"""Observe a bounded, redacted projection correlated to a frozen online test attempt."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
import json
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from django.db.models import OuterRef, Q, QuerySet, Subquery
from jsonschema import ValidationError

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.execution.models import AttemptRow, JobRow, RunRow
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


def _serialize(row: DatabaseEvidenceRow) -> dict[str, Any]:
    return {
        "snapshotId": row.business_id,
        "runId": row.run_id,
        "attemptId": row.attempt_id,
        "connectionId": row.connection_id,
        "connectionRevision": row.connection_revision,
        "createdAt": stamp(row.created_at),
        **row.result,
    }


def database_evidence(
    alias: str,
    workspace_id: str,
    run_id: str,
    employee_id: str,
    *,
    settings: "Settings",
    case_execution_id: str | None = None,
    attempt_id: str | None = None,
) -> dict[str, Any]:
    """Project the latest observations and eligible plans, optionally scoped to one failed case."""
    workspace = _authorize(alias, workspace_id, employee_id)
    threshold = database_utc(alias) - timedelta(days=settings.metadata_retention_days)
    run = _retained_run(alias, workspace, run_id, threshold)
    if run.source == "OFFLINE_IMPORT":
        return {"items": [], "plans": []}
    attempts = _attempts(alias, workspace_id, run.business_id, case_execution_id)
    if attempt_id is not None:
        attempts = attempts.filter(business_id=attempt_id)
    sources = list(
        connection_rows(alias, workspace_id)
        .filter(kind="DATABASE", enabled=True)
        .only("business_id", "revision", "configuration")
    )
    revisions = {row.business_id: row.revision for row in sources}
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
    for identifier, revision in revisions.items():
        current |= Q(connection_id=identifier, connection_revision=revision)
    items = [_serialize(row) for row in snapshots.filter(current).order_by("-id")[:25]]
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
                        return {"items": items, "plans": plans}
    return {"items": items, "plans": plans}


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


def _outcome(rule: dict[str, Any] | None, rows: list[dict[str, Any]], truncated: bool) -> str:
    if not rows or truncated:
        return "UNVERIFIABLE"
    if rule is None:
        return "OBSERVATION"
    if len(rows) != 1 or rows[0].get(rule["field"]) is None:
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


async def verify_database_evidence(
    alias: str,
    settings: "Settings",
    workspace_id: str,
    run_id: str,
    employee_id: str,
    change: dict[str, Any],
    authorize: Callable[[], object],
    *,
    refresh: Callable[[], Awaitable[None]] | None = None,
    automatic: bool = False,
    case_execution_id: str | None = None,
) -> dict[str, Any]:
    """Fence one read per employee request and settle only after rechecking the original authorization."""
    try:
        validate_api("DatabaseEvidenceVerify", change)
    except (ValueError, ValidationError):
        raise Problem(400, "INVALID_REQUEST", "Invalid database evidence query") from None
    actor = f"USER:{employee_id}"
    fingerprint = sha256(
        canonical_bytes([run_id, case_execution_id, automatic, change])
    ).hexdigest()

    def scope() -> tuple[Any, EvidenceConnectionRow]:
        authorize()
        workspace = _authorize(alias, workspace_id, employee_id, query=True, automatic=automatic)
        threshold = database_utc(alias) - timedelta(days=settings.metadata_retention_days)
        run = _retained_run(alias, workspace, run_id, threshold)
        attempt = (
            _attempts(alias, workspace_id, run.business_id, case_execution_id)
            .filter(business_id=change["attemptId"])
            .first()
        )
        source = connection_row(alias, workspace_id, change["connectionId"])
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
        env = attempt.capabilities.get("environmentVersionId")
        if (
            not ResourceVersionRow.objects.using(alias)
            .filter(
                workspace_id=workspace_id,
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
        return attempt, source

    def reserve() -> _Query | dict[str, Any]:
        attempt, source = scope()
        obj, rule = _policy(source, change)
        requests = DatabaseEvidenceRow.objects.using(alias)
        receipt = requests.filter(
            workspace_id=workspace_id, created_by=actor, request_id=change["requestId"]
        ).first()
        observed = database_utc(alias)
        if receipt:
            if (
                receipt.request_hash != fingerprint
                or receipt.connection_revision != source.revision
            ):
                raise Problem(
                    409,
                    "DATABASE_REQUEST_CONFLICT",
                    "Evidence request identity or source revision changed",
                )
            if "outcome" in receipt.result:
                if receipt.created_at < observed - timedelta(days=settings.metadata_retention_days):
                    raise Problem(410, "REPORT_EXPIRED", "Evidence retention has expired")
                return _serialize(receipt)
            if receipt.updated_at > observed - timedelta(minutes=2):
                raise Problem(
                    409, "DATABASE_QUERY_IN_PROGRESS", "The evidence request is already running"
                )
        frozen = json.loads(
            read_native_artifact(alias, workspace_id, attempt.snapshot_hash).content
        )
        if (
            frozen.get("workspaceId"),
            frozen.get("runId"),
            frozen.get("caseExecutionId"),
            frozen.get("environmentVersionId"),
        ) != (
            workspace_id,
            run_id,
            attempt.case_id,
            attempt.capabilities.get("environmentVersionId"),
        ):
            raise Problem(
                409, "DATABASE_SCOPE_UNAVAILABLE", "Frozen execution scope is inconsistent"
            )
        value = correlation_value(obj["key"], run_id, attempt.business_id, attempt.case_id, frozen)
        fence = str(uuid4())
        if receipt is None:
            receipt = requests.create(
                business_id=str(uuid4()),
                workspace_id=workspace_id,
                run_id=run_id,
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
            open_connection(settings, source),
            obj["name"],
            [rule["field"]] if rule else obj["fields"],
            rule,
            value,
            receipt.business_id,
            fence,
        )

    query = await run_orm_transaction(alias, reserve, lock_installation=True, read_committed=True)
    if isinstance(query, dict):
        return query

    def abandon() -> None:
        DatabaseEvidenceRow.objects.using(alias).filter(
            workspace_id=workspace_id,
            business_id=query.snapshot,
            result__fence=query.fence,
        ).delete()

    def settle() -> dict[str, Any]:
        _, source = scope()
        record = DatabaseEvidenceRow.objects.using(alias).get(
            business_id=query.snapshot, workspace_id=workspace_id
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
            "outcome": _outcome(query.rule, rows, truncated),
        }
        record.save(using=alias, update_fields=["result"])
        record_domain_audit(
            alias,
            actor,
            "quality.database_evidence.verified",
            record.business_id,
            actor_id=employee_id,
            workspace_id=workspace_id,
        )
        return _serialize(record)

    rows: list[dict[str, Any]] = []
    truncated = False
    settled = False
    try:
        if query.value is not None:
            try:
                read = await database_reader.read_database_evidence(
                    settings,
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
                rows, truncated = read["rows"], read["truncated"]
        if refresh is not None:
            await refresh()
        result = await run_orm_transaction(
            alias, settle, lock_installation=True, read_committed=True
        )
        settled = True
        return result
    finally:
        if not settled:
            await run_orm_transaction(alias, abandon, lock_installation=True, read_committed=True)
