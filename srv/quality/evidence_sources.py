"""Manage workspace repository references and the deployment-approved system log source."""

import re
from typing import TYPE_CHECKING, Any

from srv.core.problem import Problem
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.quality.git_mirror import validate_repository_url
from srv.workspaces.models import WorkspaceEvidenceSourceRow

if TYPE_CHECKING:
    from srv.config.settings import Settings

_REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,254}")


def kept_repository(url: str, ref: str) -> dict[str, str] | None:
    """Return only a configured repository reference."""
    return {"url": url, "ref": ref} if url else None


def _repository(value: dict[str, str] | None) -> tuple[str, str]:
    if value is None:
        return "", ""
    url, ref = value["url"], value["ref"]
    try:
        validate_repository_url(url)
    except ValueError:
        raise Problem(
            400, "EVIDENCE_REPOSITORY_INVALID", "Use an HTTPS repository URL without credentials"
        ) from None
    if (
        not _REF.fullmatch(ref)
        or ".." in ref
        or any(
            not part or part.startswith(".") or part.endswith((".", ".lock"))
            for part in ref.split("/")
        )
    ):
        raise Problem(
            400, "EVIDENCE_REPOSITORY_INVALID", "Use an HTTPS repository URL and a valid Git ref"
        )
    return url, ref


def evidence_source(alias: str, workspace_id: str) -> WorkspaceEvidenceSourceRow | None:
    """Read the source configuration from the current workspace only."""
    return (
        WorkspaceEvidenceSourceRow.objects.using(alias)
        .filter(workspace_id=workspace_id, deleted=False)
        .first()
    )


def source_configuration(
    settings: "Settings", row: WorkspaceEvidenceSourceRow | None
) -> dict[str, Any]:
    """Project addresses for the authorized management surface without deployment credentials."""
    available = [
        {"key": key, "kind": source.kind, "address": source.address}
        for key, source in sorted(settings.quality_log_sources.items())
    ]
    log_source = next(
        (source for source in available if row and source["key"] == row.log_source_key), None
    )
    return {
        "revision": row.revision if row else 0,
        "sourceRepository": (
            kept_repository(row.source_repository_url, row.source_repository_ref) if row else None
        ),
        "knowledgeRepository": (
            kept_repository(row.knowledge_repository_url, row.knowledge_repository_ref)
            if row
            else None
        ),
        "logSource": log_source,
        "availableLogSources": available,
    }


def validated_sources(settings: "Settings", change: dict[str, Any]) -> dict[str, str]:
    """Validate public input without contacting the selected systems."""
    source_url, source_ref = _repository(change["sourceRepository"])
    knowledge_url, knowledge_ref = _repository(change["knowledgeRepository"])
    log_key = change["logSourceKey"]
    if log_key is not None and log_key not in settings.quality_log_sources:
        raise Problem(400, "SYSTEM_LOG_SOURCE_UNKNOWN", "Select an approved system log source")
    return {
        "source_repository_url": source_url,
        "source_repository_ref": source_ref,
        "knowledge_repository_url": knowledge_url,
        "knowledge_repository_ref": knowledge_ref,
        "log_source_key": log_key or "",
    }


def update_sources(
    alias: str, settings: "Settings", workspace_id: str, employee_id: str, change: dict[str, Any]
) -> dict[str, Any]:
    """Update the exact revision while the caller holds the installation write lock."""
    row = evidence_source(alias, workspace_id)
    sequence = row.revision if row else 0
    if sequence != change["revision"]:
        raise Problem(
            409, "EVIDENCE_SOURCE_CONFLICT", "Read the latest workspace evidence settings"
        )
    values = validated_sources(settings, change)
    if row and all(getattr(row, field) == value for field, value in values.items()):
        return source_configuration(settings, row)
    principal = f"USER:{employee_id}"
    current = database_utc(alias)
    if row:
        for field, value in values.items():
            setattr(row, field, value)
        row.revision += 1
        row.updated_by = principal
        row.updated_at = current
        row.save(using=alias, update_fields=[*values, "revision", "updated_by", "updated_at"])
    else:
        row = WorkspaceEvidenceSourceRow.objects.using(alias).create(
            workspace_id=workspace_id,
            revision=1,
            **values,
            created_by=principal,
            updated_by=principal,
            created_at=current,
            updated_at=current,
        )
    record_domain_audit(
        alias,
        principal,
        "workspace.evidence_sources.updated",
        workspace_id,
        actor_id=employee_id,
        workspace_id=workspace_id,
    )
    return source_configuration(settings, row)
