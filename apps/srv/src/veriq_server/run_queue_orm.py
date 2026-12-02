"""保存从不可变资源和编译溯源展开的运行与测试作业。"""

import json
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from django.db.models import CharField, IntegerField, Q
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast
from rest_framework.request import Request

from .artifact_orm import database_utc, read_native_artifact, store_native_artifact
from .contracts import asset_source_hash, canonical_bytes, validate_schema
from .control_orm import (
    ArtifactRow,
    CaseExecutionRow,
    ExecutionPlanRow,
    JobRow,
    ResourceVersionRow,
    RunRow,
    RuntimeBindingRow,
    RuntimeRow,
    ValidationReceiptRow,
    WorkspaceRow,
)
from .credentials.registry import uses_browser_sso, validate_browser_sso_scope
from .db import Database
from .execution_plan_drf import check_runtime_dispatch
from .native_control import native_state
from .resource_references_orm import freeze_native_identities
from .run_drf import ExecutionBearer, require_plan_runtime
from .service import Problem, now
from .services.compilation_provenance import validation_origin_matches
from .services.connected_datasets import (
    project_source,
    required_revalidation,
    revalidation_group,
    revalidation_key,
)
from .services.local_compiler import LOCAL_COMPILER_PREFERENCE, local_compiler_for
from .services.runs import (
    FrozenValidation,
    _CaseAxes,
    _MatrixSource,
    _RunDispatch,
    _RunRole,
    _RunVariant,
    _admit_matrix,
    execution_identities,
    frozen_draft_matrix,
)
from .services.snapshots import validate_initial_variables


@dataclass(frozen=True)
class RunQueue:
    request: Request
    database: Database
    workspace: WorkspaceRow
    initiator: str
    bearer: ExecutionBearer | None = None
    plan: ExecutionPlanRow | None = None

    @property
    def alias(self) -> str:
        return native_state(self.request).alias

    @property
    def workspace_id(self) -> str:
        return self.workspace.business_id

    @property
    def token_id(self) -> str:
        return self.bearer.token.business_id if self.bearer is not None else ""

    def _artifact(self, digest: str) -> ArtifactRow:
        return read_native_artifact(self.alias, self.workspace_id, digest)

    def _store(self, data: dict[str, Any]) -> str:
        return store_native_artifact(
            self.alias, self.workspace_id, canonical_bytes(data), native_state(self.request).actor
        )

    def version(self, version_id: str) -> ResourceVersionRow:
        version = (
            ResourceVersionRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=version_id)
            .first()
        )
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        return version

    def runtimes(self, ids: list[str]) -> list[RuntimeRow]:
        if self.bearer is None:
            return check_runtime_dispatch(self.request, self.workspace, ids)
        assert self.plan is not None
        bindings = {
            row.runtime_id: row
            for row in RuntimeBindingRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, runtime_id__in=ids)
            .select_related("runtime")
        }
        selected = []
        for runtime_id in ids:
            binding = bindings.get(runtime_id)
            require_plan_runtime(self.request, self.workspace, self.plan, self.bearer, binding)
            assert binding is not None
            selected.append(binding.runtime)
        return selected

    def _dispatch(self, data: dict[str, Any], runtimes: list[RuntimeRow] | None) -> _RunDispatch:
        if (
            sum(key in data for key in ("caseVersionIds", "suiteVersionId", "draftValidationJobId"))
            != 1
        ):
            raise Problem(
                400,
                "INVALID_SELECTION",
                "Select CASE versions, one SUITE or one immutable draft validation job",
            )
        if data.get("dataRowKeys") is not None and "draftValidationJobId" not in data:
            raise Problem(422, "INVALID_DATA_ROW_SELECTION", "Rows require a frozen draft CASE")
        if not data["runtimeIds"]:
            raise Problem(422, "RUNTIME_REQUIRED", "Explicit Runtime selection required")
        selected = runtimes if runtimes is not None else self.runtimes(data["runtimeIds"])
        locations = {row.location for row in selected}
        location = data.get("executionLocation") or (
            next(iter(locations)) if len(locations) == 1 else None
        )
        if not location or locations != {location}:
            raise Problem(
                422,
                "RUNTIME_LOCATION_MISMATCH",
                "Selected Runtimes must match requested execution location",
            )
        environment = self.version(data["environmentVersionId"])
        if environment.kind != "ENVIRONMENT":
            raise Problem(422, "ENVIRONMENT_REQUIRED", "Selected published Environment is required")
        return _RunDispatch(
            [row.business_id for row in selected],
            location,
            environment.business_id,
            environment.resource_id,
            environment.document_json["document"],
        )

    def _job(self, job_id: str) -> JobRow:
        job = (
            JobRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job_id)
            .first()
        )
        if job is None:
            raise Problem(404, "JOB_NOT_FOUND", "Job not found")
        return job

    def _published_source(
        self, version: ResourceVersionRow
    ) -> tuple[JobRow, dict[str, Any], dict[str, Any], ValidationReceiptRow]:
        receipt = (
            ValidationReceiptRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=version.receipt_id)
            .first()
        )
        if receipt is None or (receipt.resource_id, receipt.revision, receipt.engine_version) != (
            version.resource_id,
            version.draft_revision,
            version.engine_version,
        ):
            raise Problem(
                409,
                "COMPILED_PROVENANCE_REQUIRED",
                "Published executable requires managed provenance",
            )
        validation = self._job(receipt.job_id)
        if not validation_origin_matches(validation, receipt):
            raise Problem(
                409,
                "COMPILED_PROVENANCE_REQUIRED",
                "Published receipt no longer matches completed validation",
            )
        source = json.loads(self._artifact(validation.snapshot_hash).content)
        if (
            receipt.source_hash != version.source_hash
            or asset_source_hash(source) != source["sourceHash"]
            or source["sourceHash"] != receipt.source_hash
        ):
            raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Published source identity differs")
        bundle = json.loads(self._artifact(receipt.compiled_bundle_sha256).content)
        if (
            validate_schema("CompiledAssetBundle", bundle)
            or bundle["sourceHash"] != source["sourceHash"]
        ):
            raise Problem(
                409, "COMPILED_PROVENANCE_REQUIRED", "Compiled descriptor differs from source"
            )
        for file in bundle["files"]:
            if self._artifact(file["sha256"]).size_bytes != file["sizeBytes"]:
                raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Compiled bytes differ")
        return validation, source, bundle, receipt

    def _revalidation(
        self,
        job: JobRow,
        source: dict[str, Any],
        compiled: dict[str, Any],
        receipt: ValidationReceiptRow,
    ) -> tuple[FrozenValidation, str | None]:
        needed = required_revalidation(source, compiled, job.required_capabilities)
        if needed is None:
            return (
                FrozenValidation(job.business_id, job.snapshot_hash),
                receipt.compiled_bundle_sha256,
            )
        group = revalidation_group(
            job.business_id,
            self.initiator,
            self.token_id or None,
            self.plan.business_id if self.plan else None,
            needed,
        )
        jobs = JobRow.objects.using(self.alias)
        existing = (
            jobs.filter(workspace_id=self.workspace_id, subject_id=job.subject_id)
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
        generation = 0
        if existing is not None:
            if existing.state != "CANCEL_REQUESTED" and (
                existing.state != "FINISHED" or existing.outcome == "PASSED"
            ):
                return FrozenValidation(existing.business_id, existing.snapshot_hash), None
            generation = existing.required_capabilities.get("revalidationGeneration", 0) + 1
        try:
            manifest = json.loads(self._artifact(job.manifest_hash).content)
            canonical_bytes(manifest)
            if not isinstance(manifest, dict) or validate_schema("JobManifestV1", manifest):
                raise ValueError
        except (ValueError, RecursionError):
            raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid frozen document") from None
        job_id = str(uuid4())
        manifest.update(jobId=job_id, snapshotSha256=self._store(project_source(source)))
        preference: dict[str, Any] = {}
        local = local_compiler_for(self.database, source["engineVersion"])
        if local is not None:
            preference = {
                "server_compile_preferred_node": local.node_id,
                "has_server_compile_preferred_node": True,
                "server_compile_preferred_until": database_utc(self.alias)
                + LOCAL_COMPILER_PREFERENCE,
                "has_server_compile_preferred_until": True,
            }

            async def notify() -> None:
                local.notify_queued()

            native_state(self.request).after_commit = notify
        self._write_job(
            job_id,
            job.subject_id,
            job.snapshot_hash,
            self._store(manifest),
            {
                "engineVersion": source["engineVersion"],
                "compileAssets": True,
                "connectedDatasets": "2.0",
                **needed,
                "publishedValidationJobId": job.business_id,
                "revalidationGroup": group,
                "revalidationGeneration": generation,
                **(
                    {"revalidationPlanId": self.plan.business_id}
                    if self.bearer and self.plan
                    else {}
                ),
            },
            kind="VALIDATE",
            validation_key=revalidation_key(group, generation),
            has_validation_key=True,
            **preference,
        )
        return FrozenValidation(job_id, job.snapshot_hash), None

    def _matrix(self, data: dict[str, Any]) -> list[tuple[_MatrixSource, _CaseAxes]]:
        if "draftValidationJobId" in data:
            candidate = self._job(data["draftValidationJobId"])
            if candidate.kind != "VALIDATE":
                raise Problem(
                    422, "INVALID_DRAFT_CANDIDATE", "Immutable validation candidate required"
                )
            return frozen_draft_matrix(
                FrozenValidation(candidate.business_id, candidate.snapshot_hash),
                json.loads(self._artifact(candidate.snapshot_hash).content),
                data,
            )
        ids = [data["suiteVersionId"]] if "suiteVersionId" in data else data["caseVersionIds"]
        selections = []
        for version_id in ids:
            version = self.version(version_id)
            if version.kind != ("SUITE" if "suiteVersionId" in data else "CASE"):
                raise Problem(422, "INVALID_SELECTION", "Resource kind differs from selection")
            validation, source, bundle, receipt = self._published_source(version)
            root = next(asset for asset in source["assets"] if asset["versionId"] == version_id)
            frozen, compiled = self._revalidation(validation, source, bundle, receipt)
            selections.append((root, source, frozen, compiled))
        return _admit_matrix(selections, data, None)

    def _write_job(
        self,
        job_id: str,
        subject: str,
        snapshot: str,
        manifest: str,
        capabilities: dict[str, Any],
        *,
        kind: str,
        **fields: Any,
    ) -> None:
        actor = native_state(self.request).actor
        JobRow.objects.using(self.alias).create(
            business_id=job_id,
            workspace_id=self.workspace_id,
            subject_id=subject,
            kind=kind,
            state="QUEUED",
            snapshot_hash=snapshot,
            manifest_hash=manifest,
            required_capabilities=capabilities,
            requester_service_token_id=self.token_id,
            has_requester_service_token_id=bool(self.token_id),
            initiator_user_id=self.initiator,
            created_at=now(),
            created_by=actor,
            updated_by=actor,
            **fields,
        )

    def _enqueue(
        self,
        run: RunRow,
        variant: _RunVariant,
        published: bool,
        dispatch: _RunDispatch,
        data: dict[str, Any],
    ) -> dict[str, Any]:
        execution = variant.execution(self.workspace_id, run.business_id, published)
        actor = native_state(self.request).actor
        CaseExecutionRow.objects.using(self.alias).create(
            business_id=execution.id,
            workspace_id=execution.workspace_id,
            run_id=execution.run_id,
            case_version_id=execution.case_version_id,
            published_case_version_id=execution.published_case_version_id or "",
            has_published_case_version_id=execution.published_case_version_id is not None,
            candidate_version_id=execution.candidate_version_id or "",
            has_candidate_version_id=execution.candidate_version_id is not None,
            source_snapshot_hash=execution.source_snapshot_hash,
            variant_key=execution.variant_key,
            provenance=execution.provenance,
            state=execution.state,
            created_by=actor,
            updated_by=actor,
        )
        frozen = variant.snapshot(execution, dispatch, data.get("variables", {}))
        snapshot = self._store(frozen)
        job_id = str(uuid4())
        manifest = self._store(variant.manifest(self.workspace_id, execution.id, job_id, snapshot))
        cleanup = variant.cleanup_snapshot(dispatch, self.workspace_id, frozen)
        cleanup_hash = self._store(cleanup) if cleanup is not None else None
        runtime = dispatch.runtime_ids[0] if len(dispatch.runtime_ids) == 1 else ""
        self._write_job(
            job_id,
            execution.id,
            snapshot,
            manifest,
            variant.required_capabilities(dispatch, frozen, cleanup_hash),
            kind="TEST",
            run_id=run.business_id,
            has_run_id=True,
            case_execution_id=execution.id,
            has_case_execution_id=True,
            requested_runtime_id=runtime,
            has_requested_runtime_id=bool(runtime),
            requested_location=dispatch.location,
            has_requested_location=True,
            max_retries=data.get("maxRetries", 0),
        )
        return {
            "caseExecutionId": execution.id,
            "snapshotSha256": snapshot,
            "provenance": execution.provenance,
        }

    def create(
        self,
        data: dict[str, Any],
        key: str,
        fingerprint: str,
        *,
        runtimes: list[RuntimeRow] | None = None,
    ) -> RunRow:
        """在安装锁中完成全局容量、冻结读取、运行和全部作业入队。"""
        if RunRow.objects.using(self.alias).exclude(state="FINISHED").count() >= 10:
            raise Problem(429, "RUN_LIMIT", "At most ten unfinished Runs are admitted")
        dispatch = self._dispatch(data, runtimes)
        entries = self._matrix(data)
        run = self._new_run(
            key,
            fingerprint,
            dispatch.location,
            self._store({"request": data}),
            (
                "HTTP_TRIGGER"
                if self.plan
                else "DEBUG" if "draftValidationJobId" in data else "MANUAL"
            ),
        )
        case_ids = {axes.case_id for _, axes in entries if axes.roles and axes.browsers}
        published_ids = set(
            ResourceVersionRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id__in=case_ids)
            .values_list("business_id", flat=True)
        )
        matrix = []
        for source, axes in entries:
            document = source.assets[axes.case_id]["document"]
            validate_initial_variables(
                document.get("initialVariables", {}), data.get("variables", {})
            )
            for key_name in axes.roles:
                identities = execution_identities(dispatch.environment, key_name, document)
                adapters = freeze_native_identities(self.alias, self.workspace_id, identities)
                validate_browser_sso_scope(dispatch.environment, adapters)
                role = _RunRole(
                    key_name, identities, adapters, uses_browser_sso(identities[0], adapters)
                )
                for browser in axes.browsers:
                    if role.browser_sso and browser != "chromium":
                        raise Problem(422, "SSO_SCOPE_UNAVAILABLE", "Browser SSO requires Chromium")
                    for row in axes.rows:
                        variant = _RunVariant(source, axes, role, browser, row)
                        matrix.append(
                            self._enqueue(
                                run, variant, axes.case_id in published_ids, dispatch, data
                            )
                        )
        run.snapshot_hash = self._store(
            {"runId": run.business_id, "request": data, "matrix": matrix}
        )
        fields = ["snapshot_hash"]
        if not matrix:
            run.state, run.outcome_value, run.reason_code_value = (
                "FINISHED",
                "INCOMPLETE",
                "NO_CASES_SELECTED",
            )
            run.has_outcome = run.has_reason_code = True
            fields += [
                "state",
                "outcome_value",
                "has_outcome",
                "reason_code_value",
                "has_reason_code",
            ]
        run.save(update_fields=fields)
        return run

    def skip(self, data: dict[str, Any], key: str, fingerprint: str, location: str) -> RunRow:
        assert self.plan is not None
        snapshot = self._store({"request": data, "planRevision": self.plan.revision})
        return self._new_run(
            key,
            fingerprint,
            location,
            snapshot,
            "HTTP_TRIGGER",
            state="FINISHED",
            outcome_value="SKIPPED",
            has_outcome=True,
            reason_code_value="OVERLAP_SKIPPED",
            has_reason_code=True,
        )

    def _new_run(
        self,
        key: str,
        fingerprint: str,
        location: str,
        snapshot: str,
        trigger: str,
        *,
        state: str = "QUEUED",
        **facts: Any,
    ) -> RunRow:
        plan = self.plan
        actor = native_state(self.request).actor
        return RunRow.objects.using(self.alias).create(
            business_id=str(uuid4()),
            workspace_id=self.workspace_id,
            initiator_user_id=self.initiator,
            idempotency_key=key,
            request_hash=fingerprint,
            trigger_kind=trigger,
            source=location,
            state=state,
            snapshot_hash=snapshot,
            plan_id=plan.business_id if plan else "",
            has_plan_id=plan is not None,
            plan_revision=plan.revision if plan else 0,
            has_plan_revision=plan is not None,
            plan_sequence=plan.next_sequence if plan else 0,
            has_plan_sequence=plan is not None,
            requester_service_token_id=self.token_id,
            has_requester_service_token_id=bool(self.token_id),
            created_at=now(),
            created_by=actor,
            updated_by=actor,
            **facts,
        )
