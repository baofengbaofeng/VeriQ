"""Create persistent revalidation from the original publish validation and initiator scope.

Device claims and matrix dispatch share the same content projection and compiler wakeup.
"""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from django.db import transaction
from django.db.models import CharField, IntegerField, Q
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.core.clock import now
from srv.core.contracts import canonical_bytes
from srv.execution.models import JobRow
from srv.execution.services.candidate_sources_orm import CandidateSources
from srv.execution.services.local_compiler import (
    LOCAL_COMPILER_PREFERENCE,
    LocalCompiler,
    local_compiler_for,
)
from srv.persistence.db import Database
from srv.persistence.django_orm import database_utc
from srv.resources.datasets.services.connected_datasets import (
    project_source,
    required_revalidation,
    revalidation_group,
    revalidation_key,
)
from srv.resources.models import ValidationReceiptRow


@dataclass(frozen=True)
class ValidatedBundle:
    """Keep a validated source with its original job, compiled contents, and matching receipt."""

    job: JobRow
    source: dict[str, Any]
    compiled: dict[str, Any]
    receipt: ValidationReceiptRow


@dataclass(frozen=True)
class RevalidationRequest:
    """Keep the original job authorizations and node-local post-commit notification together."""

    database: Database
    initiator: str
    token_id: str | None
    plan_id: str | None
    after_commit: Callable[[Callable[[], Awaitable[None]]], None]


def _latest_generation(sources: CandidateSources, job: JobRow, group: str) -> JobRow | None:
    jobs = JobRow.objects.using(sources.alias)
    return (
        jobs.filter(workspace_id=sources.workspace_id, subject_id=job.subject_id)
        .alias(
            source_group=Cast(
                KeyTextTransform("revalidationGroup", "required_capabilities"), CharField()
            ),
            generation=Cast(
                KeyTextTransform("revalidationGeneration", "required_capabilities"),
                IntegerField(),
            ),
        )
        .filter(Q(has_validation_key=True, validation_key=group) | Q(source_group=group))
        .order_by("-generation", "-business_id")
        .first()
    )


def _preference(local: LocalCompiler | None, alias: str) -> dict[str, Any]:
    if local is None:
        return {}
    return {
        "server_compile_preferred_node": local.node_id,
        "has_server_compile_preferred_node": True,
        "server_compile_preferred_until": database_utc(alias) + LOCAL_COMPILER_PREFERENCE,
        "has_server_compile_preferred_until": True,
    }


def revalidate_bundle(
    sources: CandidateSources,
    request: RevalidationRequest,
    approved: ValidatedBundle,
) -> tuple[JobRow, str | None]:
    """Choose a reusable result from the original frozen source and approved artifact.

    When needed, write the next revalidation generation and wake the same node's compiler only after
    commit.
    """
    job, source = approved.job, approved.source
    needed = required_revalidation(source, approved.compiled, job.required_capabilities)
    if needed is None:
        return job, approved.receipt.compiled_bundle_sha256
    group = revalidation_group(
        job.business_id,
        request.initiator,
        request.token_id,
        request.plan_id,
        needed,
    )
    existing = _latest_generation(sources, job, group)
    generation = 0
    if existing is not None:
        if existing.state != "CANCEL_REQUESTED" and (
            existing.state != "FINISHED" or existing.outcome == "PASSED"
        ):
            return existing, None
        generation = existing.required_capabilities.get("revalidationGeneration", 0) + 1
    manifest = sources.frozen(job.manifest_hash, "JobManifestV1")
    job_id = str(uuid4())
    manifest.update(
        jobId=job_id, snapshotSha256=sources.store(canonical_bytes(project_source(source)))
    )
    local = local_compiler_for(request.database, source["engineVersion"])
    queued = JobRow.objects.using(sources.alias).create(
        business_id=job_id,
        workspace_id=sources.workspace_id,
        subject_id=job.subject_id,
        snapshot_hash=job.snapshot_hash,
        manifest_hash=sources.store(canonical_bytes(manifest)),
        required_capabilities={
            "engineVersion": source["engineVersion"],
            "compileAssets": True,
            "connectedDatasets": "2.0",
            **needed,
            "publishedValidationJobId": job.business_id,
            "revalidationGroup": group,
            "revalidationGeneration": generation,
            **({"revalidationPlanId": request.plan_id} if request.token_id else {}),
        },
        kind="VALIDATE",
        state="QUEUED",
        validation_key=revalidation_key(group, generation),
        has_validation_key=True,
        requester_service_token_id=request.token_id or "",
        has_requester_service_token_id=request.token_id is not None,
        initiator_user_id=request.initiator,
        created_at=now(),
        created_by=sources.actor,
        updated_by=sources.actor,
        **_preference(local, sources.alias),
    )
    if local is not None:

        async def notify() -> None:
            local.notify_queued()

        transaction.on_commit(lambda: request.after_commit(notify), using=sources.alias)
    return queued, None
