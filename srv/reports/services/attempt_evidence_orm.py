"""Project event history and evidence reads for authorized Attempts."""

import json
from collections.abc import Callable
from hashlib import sha256
from typing import Any

from cryptography.exceptions import InvalidTag

from srv.config.settings import Settings
from srv.core.contracts import validate_schema
from srv.core.problem import Problem
from srv.credentials.crypto import EncryptedValue
from srv.credentials.models import CredentialVersionRow
from srv.credentials.service import configured_keyring
from srv.execution.models import AttemptEventRow, AttemptRow, JobRow, RunRow
from srv.reports.models import (
    ArtifactRow,
    OfflineAttemptRow,
    OfflineImportRow,
)
from srv.reports.services.report import (
    display_case,
    display_environment,
    display_labels,
    project_offline_history,
    project_online_history,
)
from srv.workspaces.models import WorkspaceRow


def _online_attempt(alias: str, workspace_id: str, attempt_id: str) -> AttemptRow | None:
    return (
        AttemptRow.objects.using(alias)
        .filter(workspace_id=workspace_id, business_id=attempt_id)
        .first()
    )


def _offline_attempt(alias: str, workspace_id: str, attempt_id: str) -> OfflineAttemptRow | None:
    return (
        OfflineAttemptRow.objects.using(alias)
        .filter(workspace_id=workspace_id, business_id=attempt_id)
        .first()
    )


def _check_retention(facts: dict[str, Any]) -> None:
    if facts.get("metadataExpiredAt"):
        raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")


def _require_online_attempt(alias: str, workspace_id: str, attempt_id: str) -> AttemptRow:
    attempt = _online_attempt(alias, workspace_id, attempt_id)
    if attempt is None:
        raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
    _check_retention(attempt.facts)
    return attempt


def _inline_artifact(alias: str, workspace_id: str, digest: str) -> ArtifactRow:
    row = (
        ArtifactRow.objects.using(alias)
        .filter(workspace_id=workspace_id, sha256=digest, has_content=True, has_expired_at=False)
        .first()
    )
    if (
        row is None
        or row.size_bytes != len(row.content)
        or sha256(row.content).hexdigest() != digest
    ):
        raise Problem(409, "INVALID_ARTIFACT", "Immutable artifact missing or corrupt")
    return row


def _secret_values(
    alias: str, settings: Settings, workspace_id: str, snapshot: dict[str, Any]
) -> tuple[set[str], bool]:
    values: set[str] = set()

    def collect(value: Any) -> None:
        if isinstance(value, str) and value:
            values.add(value)
        elif isinstance(value, list):
            for item in value:
                collect(item)
        elif isinstance(value, dict):
            for item in value.values():
                collect(item)

    pins = snapshot.get("secretVersions", [])
    try:
        ring = configured_keyring(settings)
        for pin in pins:
            row = (
                CredentialVersionRow.objects.using(alias)
                .filter(
                    workspace_id=workspace_id,
                    business_id=pin["versionId"],
                    secret_ref=pin["secretRef"],
                )
                .first()
            )
            if row is None:
                return set(), False
            collect(
                ring.decrypt(
                    workspace_id,
                    row.secret_ref,
                    row.business_id,
                    EncryptedValue(row.key_id, row.nonce, row.ciphertext),
                )
            )
    except (ValueError, KeyError, InvalidTag):
        return set(), False
    return values, True


# AI, HTTP, MCP and report streams share this bounded paging and source-selection interface.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def attempt_history(
    alias: str,
    config: Settings,
    workspace: WorkspaceRow,
    attempt_id: str,
    after: int,
    limit: int = 100,
    byte_budget: int = 1024 * 1024,
    *,
    offline_source: bool | None = None,
) -> dict[str, Any]:
    """Read bounded history for an authorized workspace attempt.

    Ordinary reads and report streams share the projection.
    """
    offline = (
        _offline_attempt(alias, workspace.business_id, attempt_id)
        if offline_source is not False
        else None
    )
    if offline is not None:
        _check_retention(offline.facts)
        return project_offline_history(
            offline.document["events"][after : after + limit + 1],
            attempt_id,
            after,
            limit,
            byte_budget,
        )
    if offline_source is True:
        raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")

    attempt = _require_online_attempt(alias, workspace.business_id, attempt_id)
    rows = (
        AttemptEventRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            attempt_id=attempt.business_id,
            sequence__gt=after,
        )
        .order_by("sequence")
        .values_list("document", flat=True)[: limit + 1]
    )
    secrets: set[str]
    try:
        archive = _inline_artifact(alias, workspace.business_id, attempt.snapshot_hash)
        snapshot = json.loads(archive.content)
    except (Problem, ValueError):
        secrets, available = set(), False
    else:
        secrets, available = _secret_values(alias, config, workspace.business_id, snapshot)
    return project_online_history(list(rows), (secrets, available), after, limit, byte_budget)


def _offline_display(
    alias: str,
    workspace: WorkspaceRow,
    run_id: str,
    attempt_id: str,
    check_report: Callable[[], None] | None,
) -> dict[str, Any]:
    offline = _offline_attempt(alias, workspace.business_id, attempt_id)
    if offline is None:
        raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
    imported = (
        OfflineImportRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            business_id=offline.import_id,
            run_id=run_id,
        )
        .first()
    )
    if imported is None:
        raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found in Run")
    if check_report is not None:
        check_report()
    _check_retention(offline.facts)
    return {
        "display": None,
        "metadataStatus": "REDACTED",
        "environment": {
            key: value
            for key, value in imported.declared["actualEnvironment"].items()
            if key in {"baseURL", "apiBaseURL", "locale", "timezone"}
        },
    }


# Report and MCP consumers optionally recheck report visibility after resolving the selected attempt.
# pylint: disable-next=too-many-arguments
def attempt_display(
    alias: str,
    config: Settings,
    workspace: WorkspaceRow,
    run: RunRow,
    attempt_id: str,
    *,
    check_report: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Show only attempt data belonging to the current run.

    Online labels come from frozen artifacts; offline imports project only permitted redacted fields.
    """
    run_id = run.business_id
    if run.source == "OFFLINE_IMPORT":
        return _offline_display(alias, workspace, run_id, attempt_id, check_report)

    attempt = _online_attempt(alias, workspace.business_id, attempt_id)
    if attempt is None:
        raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
    if (
        not JobRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            business_id=attempt.job_id,
            kind="TEST",
            has_run_id=True,
            run_id=run_id,
        )
        .exists()
    ):
        raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found in this Run")
    if check_report is not None:
        check_report()
    _check_retention(attempt.facts)

    return _online_display(alias, config, workspace.business_id, attempt)


def _online_display(
    alias: str, config: Settings, workspace_id: str, attempt: AttemptRow
) -> dict[str, Any]:
    def inline(digest: str) -> ArtifactRow:
        return _inline_artifact(alias, workspace_id, digest)

    snapshot = json.loads(inline(attempt.snapshot_hash).content)
    secrets, available = _secret_values(alias, config, workspace_id, snapshot)
    result = display_environment(snapshot, secrets, available)
    if not available:
        return {**result, "metadataStatus": "REDACTED"}
    manifest = json.loads(inline(attempt.manifest_hash).content)
    if not manifest.get("compiledBundleSha256"):
        return result
    bundle = json.loads(inline(manifest["compiledBundleSha256"]).content)
    member = next(
        (file for file in bundle["files"] if file["path"] == "metadata/report-display.json"),
        None,
    )
    if member is None:
        return result
    artifact = inline(member["sha256"])
    if artifact.size_bytes != member["sizeBytes"]:
        raise Problem(409, "INVALID_ARTIFACT", "Report display size differs from descriptor")
    selected = display_case(json.loads(artifact.content), manifest["caseVersionId"])
    expected_member = next(
        (file for file in bundle["files"] if file["path"] == "metadata/expected-plans.json"),
        None,
    )
    if selected is None or expected_member is None:
        raise Problem(409, "INVALID_REPORT_DISPLAY", "Report case metadata is missing")
    return display_labels(
        result, selected, json.loads(inline(expected_member["sha256"]).content), secrets
    )


def failure_event_page(
    attempt_id: str, metadata: dict[str, Any], history: dict[str, Any]
) -> dict[str, Any]:
    """Emit only public IDs and fixed labels of failed steps and failed assertions.

    The original event-page watermark supports reading later batches.
    """
    steps = {step["id"]: step for step in (metadata["display"] or {}).get("steps", [])}
    failures = []
    for event in history["items"]:
        event_type = event["type"]
        payload = event["payload"]
        status = payload.get("status")
        if event_type not in {"STEP_FINISHED", "ASSERTION_RESULT"} or status not in {
            "FAILED",
            "ERROR",
        }:
            continue
        failure = {"sequence": event["sequence"], "type": event_type, "status": status}
        for field in ("stepId", "assertionId"):
            if field in event and not validate_schema("Key", event[field]):
                failure[field] = event[field]
        if payload.get("severity") in {"BLOCK", "CONTINUE_FAIL", "WARN"}:
            failure["severity"] = payload["severity"]
        if (step := steps.get(failure.get("stepId"))) is not None:
            failure["stepAction"] = step["action"]
            assertion = next(
                (a for a in step["assertions"] if a["id"] == failure.get("assertionId")), None
            )
            if assertion is not None:
                failure["assertionType"] = assertion["type"]
                if "operator" in assertion:
                    failure["assertionOperator"] = assertion["operator"]
        failures.append(failure)
    return {
        "attemptId": attempt_id,
        "metadataStatus": metadata["metadataStatus"],
        "failureEvents": failures,
        "nextSequence": history["nextSequence"],
        "hasMore": history["hasMore"],
    }
