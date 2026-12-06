"""Build run requests from frozen resources and verified compilation provenance.

Select Runtime under current authorization and save the snapshot and test jobs.
"""

import json
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import dataclass
from typing import Any, cast
from uuid import uuid4


from srv.core.clock import now
from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.credentials.registry import uses_browser_sso, validate_browser_sso_scope
from srv.devices.models import RuntimeBindingRow, RuntimeRow
from srv.execution.models import CaseExecutionRow, ExecutionPlanRow, JobRow, RunRow
from srv.execution.services.candidate_sources_orm import CandidateSources
from srv.execution.services.revalidation_orm import (
    RevalidationRequest,
    ValidatedBundle,
    revalidate_bundle,
)
from srv.execution.services.dispatch_orm import check_runtime_dispatch
from srv.execution.services.run_access_orm import ExecutionBearer, require_plan_runtime
from srv.execution.services.runs import (
    FrozenValidation,
    _admit_matrix,
    _CaseAxes,
    _MatrixSource,
    _RunDispatch,
    _RunRole,
    _RunVariant,
    execution_identities,
    frozen_draft_matrix,
)
from srv.persistence.db import Database
from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
from srv.reports.models import ArtifactRow
from srv.resources.models import ResourceRow, ResourceVersionRow, ValidationReceiptRow
from srv.resources.resource_references_orm import freeze_native_identities
from srv.resources.services.snapshots import validate_initial_variables
from srv.resources.services.validation_queries_orm import published_validation_receipt
from srv.workspaces.models import WorkspaceRow


@dataclass(frozen=True)
class RunSelection:
    """Read and validate the same frozen inputs for enqueue and plan preview."""

    alias: str
    workspace_id: str

    def _artifact(self, digest: str) -> ArtifactRow:
        return read_native_artifact(self.alias, self.workspace_id, digest)

    def version(self, version_id: str) -> ResourceVersionRow:
        """Fetch the frozen version by business ID in the authorized workspace.

        Missing and out-of-workspace versions use the same query failure response.
        """
        version = (
            ResourceVersionRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=version_id)
            .first()
        )
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        return version

    def active_plan_selection(self, plan: ExecutionPlanRow) -> dict[str, Any]:
        """Resolve the pinned roots and require active owning resources."""
        resources = ResourceRow.objects.using(self.alias).filter(workspace_id=self.workspace_id)
        selection = cast(dict[str, Any], plan.selection)
        for value in (selection["suiteVersionId"], selection["environmentVersionId"]):
            version = self.version(value)
            resource = resources.filter(business_id=version.resource_id).first()
            if resource is None:
                raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
            if resource.status == "ARCHIVED":
                raise Problem(
                    409, "RESOURCE_ARCHIVED", "Plan requires an active published resource"
                )
        return selection

    def dispatch(self, data: dict[str, Any], selected: list[RuntimeRow]) -> _RunDispatch:
        """Bind authorized devices to the pinned environment and common execution location."""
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

    def published(
        self, version_id: str, kind: str
    ) -> tuple[dict[str, Any], dict[str, Any], JobRow, dict[str, Any], ValidationReceiptRow]:
        """Read one verified published source without scheduling compilation."""
        version = self.version(version_id)
        if version.kind != kind:
            raise Problem(422, "INVALID_SELECTION", "Resource kind differs from selection")
        validation, source, bundle, receipt = self._published_source(version)
        root = next(asset for asset in source["assets"] if asset["versionId"] == version_id)
        return root, source, validation, bundle, receipt

    def _published_source(
        self, version: ResourceVersionRow
    ) -> tuple[JobRow, dict[str, Any], dict[str, Any], ValidationReceiptRow]:
        validation, receipt = published_validation_receipt(self.alias, version)
        source = json.loads(self._artifact(validation.snapshot_hash).content)
        if (
            asset_source_hash(source) != source["sourceHash"]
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

    def variants(
        self,
        entries: list[tuple[_MatrixSource, _CaseAxes]],
        dispatch: _RunDispatch,
        variables: dict[str, Any],
    ) -> Iterator[_RunVariant]:
        """Expand suite entry, role, browser, and data row in frozen run order."""
        for source, axes in entries:
            document = source.assets[axes.case_id]["document"]
            validate_initial_variables(document.get("initialVariables", {}), variables)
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
                        yield _RunVariant(source, axes, role, browser, row)


@dataclass(frozen=True)
# Native HTTP, MCP and Agent adapters construct this immutable enqueue context.
class RunQueue:  # pylint: disable=too-many-instance-attributes
    """Hold this enqueue's workspace, initiating identity, and plan context.

    Resource and device filtering reuse the same database alias and scope.
    """

    alias: str
    actor: str
    database: Database
    workspace: WorkspaceRow
    initiator: str
    after_commit: Callable[[Callable[[], Awaitable[None]]], None]
    bearer: ExecutionBearer | None = None
    plan: ExecutionPlanRow | None = None

    @property
    def workspace_id(self) -> str:
        """Return the workspace business ID fixed at enqueue time.

        Resource lookup, artifact keys, and run records reuse the same authorized workspace.
        """
        return self.workspace.business_id

    @property
    def selection(self) -> RunSelection:
        """Read this run's input selection within the authorized workspace."""
        return RunSelection(self.alias, self.workspace_id)

    @property
    def token_id(self) -> str:
        """Mark machine-initiated runs with the service token business ID.

        Employee requests return None; persistence also records whether the field exists.
        """
        return self.bearer.token.business_id if self.bearer is not None else ""

    def _store(self, data: dict[str, Any]) -> str:
        return store_native_artifact(
            self.alias, self.workspace_id, canonical_bytes(data), self.actor
        )

    def runtimes(self, ids: list[str]) -> list[RuntimeRow]:
        """Check each requested device's current dispatch permission for an employee or plan service token.

        Return devices still valid for that principal and workspace.
        """
        if self.bearer is None:
            return check_runtime_dispatch(self.alias, self.initiator, self.workspace, ids)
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
            require_plan_runtime(self.alias, self.workspace, self.plan, self.bearer, binding)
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
        return self.selection.dispatch(data, selected)

    def _job(self, job_id: str) -> JobRow:
        job = (
            JobRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job_id)
            .first()
        )
        if job is None:
            raise Problem(404, "JOB_NOT_FOUND", "Job not found")
        return job

    def _revalidation(
        self,
        job: JobRow,
        source: dict[str, Any],
        compiled: dict[str, Any],
        receipt: ValidationReceiptRow,
    ) -> tuple[FrozenValidation, str | None]:
        selected, bundle_hash = revalidate_bundle(
            CandidateSources(self.alias, self.actor, self.workspace_id),
            RevalidationRequest(
                self.database,
                self.initiator,
                self.token_id or None,
                self.plan.business_id if self.plan else None,
                self.after_commit,
            ),
            ValidatedBundle(job, source, compiled, receipt),
        )
        return FrozenValidation(selected.business_id, selected.snapshot_hash), bundle_hash

    def _matrix(self, data: dict[str, Any]) -> list[tuple[_MatrixSource, _CaseAxes]]:
        if "draftValidationJobId" in data:
            candidate = self._job(data["draftValidationJobId"])
            if candidate.kind != "VALIDATE":
                raise Problem(
                    422, "INVALID_DRAFT_CANDIDATE", "Immutable validation candidate required"
                )
            return frozen_draft_matrix(
                FrozenValidation(candidate.business_id, candidate.snapshot_hash),
                json.loads(
                    read_native_artifact(
                        self.alias, self.workspace_id, candidate.snapshot_hash
                    ).content
                ),
                data,
            )
        ids = [data["suiteVersionId"]] if "suiteVersionId" in data else data["caseVersionIds"]
        selections = []
        for version_id in ids:
            kind = "SUITE" if "suiteVersionId" in data else "CASE"
            root, source, validation, bundle, receipt = self.selection.published(version_id, kind)
            frozen, compiled = self._revalidation(validation, source, bundle, receipt)
            selections.append((root, source, frozen, compiled))
        return _admit_matrix(selections, data, None)

    def _write_test_job(
        self,
        job_id: str,
        subject: str,
        snapshot: str,
        manifest: str,
        capabilities: dict[str, Any],
        **fields: Any,
    ) -> None:
        actor = self.actor
        JobRow.objects.using(self.alias).create(
            business_id=job_id,
            workspace_id=self.workspace_id,
            subject_id=subject,
            kind="TEST",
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
        actor = self.actor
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
        self._write_test_job(
            job_id,
            execution.id,
            snapshot,
            manifest,
            variant.required_capabilities(dispatch, frozen, cleanup_hash),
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
        """Complete global capacity, frozen reads, run creation, and all job enqueue under the installation lock."""
        if RunRow.objects.using(self.alias).exclude(state="FINISHED").count() >= 10:
            raise Problem(429, "RUN_LIMIT", "At most ten unfinished Runs are admitted")
        dispatch = self._dispatch(data, runtimes)
        entries = self._matrix(data)
        manual_source = "DEBUG" if "draftValidationJobId" in data else "MANUAL"
        run = self._new_run(
            key,
            fingerprint,
            dispatch.location,
            self._store({"request": data}),
            "HTTP_TRIGGER" if self.plan else manual_source,
        )
        case_ids = {axes.case_id for _, axes in entries if axes.roles and axes.browsers}
        published_ids = set(
            ResourceVersionRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id__in=case_ids)
            .values_list("business_id", flat=True)
        )
        matrix = []
        for variant in self.selection.variants(entries, dispatch, data.get("variables", {})):
            matrix.append(
                self._enqueue(run, variant, variant.axes.case_id in published_ids, dispatch, data)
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
        """Generate the overlap-skipped snapshot from the request and plan revision.

        Create the terminal run with the original request's idempotent identity so the scheduler can
        retrieve the result.
        """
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
        **facts: Any,
    ) -> RunRow:
        plan = self.plan
        actor = self.actor
        return RunRow.objects.using(self.alias).create(
            business_id=str(uuid4()),
            workspace_id=self.workspace_id,
            initiator_user_id=self.initiator,
            idempotency_key=key,
            request_hash=fingerprint,
            trigger_kind=trigger,
            source=location,
            state=facts.pop("state", "QUEUED"),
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
