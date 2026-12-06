"""Execution-side reads are scoped by the current device lease, fence, and frozen source.

Static input, online data, and assigned artifacts are delivered separately.
"""

import json
from collections.abc import Callable
from typing import Any

from asgiref.sync import async_to_sync, sync_to_async
from django.db import connections, transaction
from django.http import HttpResponse
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.core.clock import now, stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.models import CaseExecutionRow
from srv.execution.native_attempt_access import native_attempt_header_proof, require_native_attempt
from srv.execution.services.attempt_access_orm import AttemptAuthority
from srv.persistence.django_orm import lock_native_installation
from srv.reports.artifact_orm import read_native_artifact
from srv.resources.datasets.policy import ConnectionScope, DatasetBinding
from srv.resources.datasets.request import fetch_rows
from srv.resources.datasets.services.connected_datasets import (
    DatasetSelection,
    FrozenDatasetCase,
    FrozenDatasetJob,
    assigned_http_dataset,
    historical_dataset_source,
    static_dataset_content,
)
from srv.resources.resource_references_orm import authorize_native_dataset
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import ServiceTokenRow


class _StaticSelection(RequestSerializer[dict[str, Any]]):
    selection = serializers.ChoiceField(choices=("VALIDATION_SOURCE", "DATASET", "ROW"))
    versionId = serializers.CharField(required=False, trim_whitespace=False)
    rowKey = serializers.CharField(required=False, trim_whitespace=False)


class _HttpSelection(RequestSerializer[dict[str, Any]]):
    versionId = serializers.CharField(trim_whitespace=False)
    parameters = serializers.DictField()


def _case(alias: str, authority: AttemptAuthority) -> FrozenDatasetCase | None:
    row = (
        CaseExecutionRow.objects.using(alias)
        .filter(
            workspace_id=authority.workspace.business_id,
            business_id=authority.job.case_execution_id,
        )
        .first()
    )
    if row is None:
        return None
    return FrozenDatasetCase(
        row.business_id, row.workspace_id, row.run_id, row.case_version_id, row.source_snapshot_hash
    )


def _document(content: bytes) -> dict[str, Any]:
    try:
        value = json.loads(content)
        canonical_bytes(value)
        if isinstance(value, dict):
            return value
    except (ValueError, RecursionError):
        pass
    raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid frozen document")


class StaticDataset(NativeMachineAPIView):
    """Check the execution source and device authorization in the same transaction.

    Return canonical bytes of the validation source, dataset version, or current matrix row per the
    frozen selection.
    """

    def post(self, request: Request, attempt_id: str) -> Response:
        """Validate the device and attempt proof, then restore existing frozen data per the selection.

        Managed validation devices and active execution devices follow their own gates.
        """
        selection = self.body(request, "StaticDatasetSelection", _StaticSelection)
        scope = require_native_attempt(
            request,
            attempt_id,
            native_attempt_header_proof(request),
            active=selection["selection"] != "VALIDATION_SOURCE",
        )
        job = scope.job
        if job.state not in {"LEASED", "RUNNING"}:
            raise Problem(403, "DATASET_NOT_ASSIGNED", "Attempt is not current")
        # The Django instance's foreign-key descriptor has already resolved the bound device; the
        # ForeignKey on the class attribute only defines the database column.
        # pylint: disable-next=no-member
        if job.kind == "VALIDATE" and scope.binding.runtime.trust_status != "MANAGED":
            raise Problem(403, "MANAGED_RUNTIME_REQUIRED", "Managed validation required")
        state = native_state(request)

        def load(digest: str) -> bytes:
            return read_native_artifact(state.alias, job.workspace_id, digest).content

        content = async_to_sync(static_dataset_content)(
            FrozenDatasetJob(
                job.workspace_id, job.kind, job.required_capabilities, scope.attempt.snapshot_hash
            ),
            selection,
            load_artifact=sync_to_async(load),
            load_case=sync_to_async(lambda: _case(state.alias, scope)),
        )

        async def download() -> HttpResponse:
            return HttpResponse(content, content_type="application/octet-stream")

        state.after_commit = download
        return Response()


class HttpDataset(NativeMachineAPIView):
    """Live sampling rechecks the lease and approved connection on each page, allowed retry, and return.

    The database connection is released while waiting on the network.
    """

    configuration: Settings | None = None
    body_limit = 65536
    lock_installation_on_read = True
    lock_installation_on_write = False

    def post(self, request: Request, attempt_id: str) -> Response:
        """Validate the frozen case's bound HTTP version and initiator permission.

        Then fetch live mapped rows and return the source version and sampling time.
        """
        settings = self.configuration
        assert settings is not None
        selection = self.body(request, "HttpDatasetSelection", _HttpSelection)
        proof = native_attempt_header_proof(request)
        version_id = selection["versionId"]
        state = native_state(request)
        denied = Problem(403, "DATASET_NOT_ASSIGNED", "Dataset is not assigned to this Attempt")

        def authorize(*, resolve: bool = False) -> DatasetBinding:
            scope = require_native_attempt(request, attempt_id, proof)
            job = scope.job
            if (
                job.state != "RUNNING"
                or job.kind != "TEST"
                # Django extracts the JSON object from the current job row; the Pylint-inferred
                # JSONField is used only in model declarations.
                # pylint: disable-next=no-member
                or job.required_capabilities.get("httpDatasets") != "1.0"
            ):
                raise denied
            workspace_id = scope.workspace.business_id

            def load(digest: str) -> dict[str, Any]:
                return _document(read_native_artifact(state.alias, workspace_id, digest).content)

            subject = load(scope.attempt.snapshot_hash)
            assignment = DatasetSelection(
                workspace_id,
                job.run_id if job.has_run_id else None,
                # The current job row's JSON has been decoded by Django; use the environment
                # version in the frozen capability to recheck the execution input the sample belongs
                # to.
                # pylint: disable-next=no-member
                job.required_capabilities.get("environmentVersionId"),
                version_id,
            )
            document = async_to_sync(assigned_http_dataset)(
                assignment,
                _case(state.alias, scope),
                subject,
                sync_to_async(load),
            )
            actor = job.initiator_user_id
            if job.has_requester_service_token_id:
                token = (
                    ServiceTokenRow.objects.using(state.alias)
                    .filter(business_id=job.requester_service_token_id)
                    .first()
                )
                if token is None:
                    raise denied
                actor = token.service_account_id
            return authorize_native_dataset(
                state.alias,
                settings,
                ConnectionScope(
                    workspace_id,
                    actor,
                    subject["environmentVersionId"],
                    job.has_requester_service_token_id,
                ),
                document,
                resolve=resolve,
            )

        config, secret = authorize(resolve=True)

        def current_binding() -> None:
            try:
                with transaction.atomic(using=state.alias):
                    lock_native_installation(state.alias)
                    current, _ = authorize()
                    if current != config:
                        raise denied
            finally:
                connections[state.alias].close()

        async def recheck() -> None:
            await sync_to_async(current_binding)()

        async def download() -> HttpResponse:
            rows = await fetch_rows(config, selection["parameters"], secret, recheck=recheck)
            fetched_at = stamp(now())
            await recheck()
            return HttpResponse(
                canonical_bytes(
                    {"sourceVersionId": version_id, "fetchedAt": fetched_at, "rows": rows}
                ),
                content_type="application/json",
            )

        state.after_commit = download
        return Response()


def _require_current_source(
    alias: str, authority: AttemptAuthority, load: Callable[[str], bytes]
) -> None:
    job = authority.job
    # Django delivers a dictionary after reading the job's JSONField; use its frozen compilation
    # flag to decide the compatibility path.
    # pylint: disable-next=no-member
    if job.kind in {"TEST", "VALIDATE"} and not job.required_capabilities.get("connectedDatasets"):
        original = job.snapshot_hash
        if job.kind == "TEST":
            case = _case(alias, authority)
            if case is None:
                raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Missing original case")
            original = case.source_snapshot_hash
        if historical_dataset_source(_document(load(original))) is not None:
            raise Problem(
                409,
                "CONNECTED_REVALIDATION_REQUIRED",
                "Historical assignment requires connected validation",
            )


class AssignedContent(NativeMachineAPIView):
    """Artifact downloads are limited to frozen digests in the current lease manifest.

    Historical sources containing complete data must first go through connected revalidation.
    """

    lock_installation_on_read = True

    def get(self, request: Request, workspace_id: str, attempt_id: str, digest: str) -> Response:
        """Check the attempt proof and path workspace.

        Limit digests by the frozen manifest and compiled file list, then return the binary artifact
        on success.
        """
        authority = require_native_attempt(
            request, attempt_id, native_attempt_header_proof(request), active=False
        )
        denied = Problem(404, "CONTENT_NOT_FOUND", "Content is not assigned to Attempt")
        if workspace_id != authority.workspace.business_id:
            raise denied
        state = native_state(request)
        attempt = authority.attempt

        def load(identifier: str) -> bytes:
            return read_native_artifact(state.alias, workspace_id, identifier).content

        _require_current_source(state.alias, authority, load)
        manifest = _document(load(attempt.manifest_hash))
        allowed = {attempt.manifest_hash, manifest.get("snapshotSha256", attempt.snapshot_hash)}
        if bundle_hash := manifest.get("compiledBundleSha256"):
            allowed.add(bundle_hash)
            allowed.update(item["sha256"] for item in _document(load(bundle_hash))["files"])
        if digest not in allowed:
            raise denied
        content = load(digest)

        async def download() -> HttpResponse:
            return HttpResponse(content, content_type="application/octet-stream")

        state.after_commit = download
        return Response()


def runtime_dataset_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble attempt static data, online data, and artifact download callbacks.

    The deployment-approved connection configuration is injected into the live sampling entry point.
    """
    return {
        ("dataset-static", "POST"): StaticDataset.as_view(),
        ("dataset-http", "POST"): HttpDataset.as_view(configuration=settings),
        ("content", "GET"): AssignedContent.as_view(),
    }
