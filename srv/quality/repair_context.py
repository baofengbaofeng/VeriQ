"""Relate a defect to the evidence recorded for its original failure."""

import asyncio
import re
from typing import TYPE_CHECKING, Any

from srv.core.log_format import redact_log_text
from srv.execution.services.run_queries_orm import get_workspace_case_execution, get_workspace_run
from srv.quality.evidence_connections import connection_rows
from srv.quality.defects import defect
from srv.quality.evidence_sources import evidence_source, kept_repository
from srv.quality.git_mirror import GitMirrorError, fetch_git_mirror_file
from srv.quality.system_logs import retained_logs, system_log_source_configured

if TYPE_CHECKING:
    from srv.config.settings import Settings

_COMMIT = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")


def mirror_targets(settings: "Settings", context: dict[str, Any]) -> list[tuple[str, str, str]]:
    """Only approved immutable repository references may produce text evidence."""
    targets = []
    for kind, field in (("SOURCE", "sourceRepository"), ("KNOWLEDGE", "knowledgeRepository")):
        if ref := context[field]:
            if ref["url"] in settings.quality_git_mirrors and _COMMIT.fullmatch(ref["ref"]):
                targets.append((kind, ref["url"], ref["ref"]))
    return targets


async def mirror_evidence(
    settings: "Settings", targets: list[tuple[str, str, str]]
) -> list[dict[str, str]]:
    """Read bounded readme excerpts from approved mirrors outside the transaction."""

    async def read(kind: str, url: str, commit: str) -> dict[str, str] | None:
        try:
            file = await fetch_git_mirror_file(settings, url, commit, "README.md")
        except GitMirrorError:
            return None
        excerpt = redact_log_text(file.text).strip()[:2048]
        return {
            "kind": kind,
            "commit": file.commit,
            "path": file.path,
            "sha256": file.sha256,
            "excerpt": excerpt,
        }

    return [
        entry
        for entry in await asyncio.gather(*(read(*target) for target in targets))
        if entry is not None
    ]


def repair_context(
    alias: str,
    settings: "Settings",
    workspace_id: str,
    defect_id: str,
    *,
    database_visible: bool = False,
) -> dict[str, Any]:
    """Keep repair guidance grounded in the original failed case and actual evidence availability."""
    record = defect(alias, workspace_id, defect_id)
    case = (
        get_workspace_case_execution(alias, workspace_id, record.case_execution_id)
        if record.case_execution_id
        else None
    )
    configuration = evidence_source(alias, workspace_id)
    source, knowledge = None, None
    if configuration:
        source = kept_repository(
            configuration.source_repository_url, configuration.source_repository_ref
        )
        knowledge = kept_repository(
            configuration.knowledge_repository_url, configuration.knowledge_repository_ref
        )
    run_id = case.run_id if case else None
    log_count = retained_logs(alias, settings, workspace_id, run_id).count() if run_id else 0
    roles = set(
        connection_rows(alias, workspace_id)
        .filter(enabled=True, kind="GIT")
        .values_list("configuration__role", flat=True)
    )
    actions = ["COMPARE_FAILED_STEP"]
    if log_count:
        actions.append("INSPECT_CORRELATED_LOGS")
    elif (
        run_id
        and system_log_source_configured(alias, settings, workspace_id, configuration)
        and get_workspace_run(alias, workspace_id, run_id).source != "OFFLINE_IMPORT"
    ):
        actions.append("COLLECT_SYSTEM_LOGS")
    if (
        run_id
        and database_visible
        and connection_rows(alias, workspace_id).filter(enabled=True, kind="DATABASE").exists()
    ):
        actions.append("VERIFY_DATABASE_STATE")
    if source or "SOURCE" in roles:
        actions.append("CHECK_SOURCE_REF")
    if knowledge or "KNOWLEDGE" in roles:
        actions.append("CHECK_KNOWLEDGE_REF")
    if record.state != "CLOSED":
        actions.append("VERIFY_WITH_RETEST")
    return {
        "defectId": record.business_id,
        "runId": run_id,
        "sourceRepository": source,
        "knowledgeRepository": knowledge,
        "logCount": log_count,
        "suggestedActions": actions,
        "repositoryEvidence": [],
        **({"repositoryConfigured": True} if roles else {}),
    }
