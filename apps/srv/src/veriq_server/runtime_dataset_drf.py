"""冻结数据集仅按当前设备租约和服务端的执行来源提供。"""

from collections.abc import Callable
from typing import Any
import json

from asgiref.sync import async_to_sync, sync_to_async
from django.db import connections, transaction
from django.http import HttpResponse
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .artifact_orm import read_native_artifact
from .attempt_drf import AttemptAuthority, native_attempt_header_proof, require_native_attempt
from .contracts import canonical_bytes
from .control_orm import CaseExecutionRow, InstallationRow, ServiceTokenRow
from .datasets.policy import DatasetBinding
from .datasets.request import fetch_rows
from .native_control import NativeMachineAPIView, native_state
from .resource_references_orm import authorize_native_dataset
from .service import Problem, now, stamp
from .services.connected_datasets import (
    FrozenDatasetCase,
    assigned_http_dataset,
    historical_dataset_source,
    static_dataset_content,
)
from .settings import Settings


class _StaticSelection(serializers.Serializer[dict[str, Any]]):
    selection = serializers.ChoiceField(choices=("VALIDATION_SOURCE", "DATASET", "ROW"))
    versionId = serializers.CharField(required=False, trim_whitespace=False)
    rowKey = serializers.CharField(required=False, trim_whitespace=False)


class _HttpSelection(serializers.Serializer[dict[str, Any]]):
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
    """在同一事务校验执行来源，返回当前验证源、数据版本或指定矩阵行。"""

    def post(self, request: Request, attempt_id: str) -> Response:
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
        if job.kind == "VALIDATE" and scope.binding.runtime.trust_status != "MANAGED":
            raise Problem(403, "MANAGED_RUNTIME_REQUIRED", "Managed validation required")
        state = native_state(request)

        def load(digest: str) -> bytes:
            return read_native_artifact(state.alias, job.workspace_id, digest).content

        content = async_to_sync(static_dataset_content)(
            job.workspace_id,
            job.kind,
            job.required_capabilities,
            scope.attempt.snapshot_hash,
            selection,
            load_artifact=sync_to_async(load),
            load_case=sync_to_async(lambda: _case(state.alias, scope)),
        )

        async def download() -> HttpResponse:
            return HttpResponse(content, content_type="application/octet-stream")

        state.after_commit = download
        return Response()


class HttpDataset(NativeMachineAPIView):
    """每页和重试前核对当前租约及数据连接，网络等待阶段不持有数据库连接。"""

    configuration: Settings | None = None
    body_limit = 65536
    lock_installation_on_read = True
    lock_installation_on_write = False

    def post(self, request: Request, attempt_id: str) -> Response:
        settings = self.configuration
        assert settings is not None
        selection = self.body(request, "HttpDatasetSelection", _HttpSelection)
        proof = native_attempt_header_proof(request)
        version_id = selection["versionId"]
        state = native_state(request)
        alias = state.alias
        denied = Problem(403, "DATASET_NOT_ASSIGNED", "Dataset is not assigned to this Attempt")

        def authorize(*, resolve: bool = False) -> DatasetBinding:
            scope = require_native_attempt(request, attempt_id, proof)
            job = scope.job
            if (
                job.state != "RUNNING"
                or job.kind != "TEST"
                or job.required_capabilities.get("httpDatasets") != "1.0"
            ):
                raise denied
            workspace_id = scope.workspace.business_id

            def load(digest: str) -> dict[str, Any]:
                return _document(read_native_artifact(alias, workspace_id, digest).content)

            subject = load(scope.attempt.snapshot_hash)
            document = async_to_sync(assigned_http_dataset)(
                workspace_id,
                job.run_id if job.has_run_id else None,
                job.required_capabilities.get("environmentVersionId"),
                version_id,
                _case(alias, scope),
                subject,
                sync_to_async(load),
            )
            actor = job.initiator_user_id
            if job.has_requester_service_token_id:
                token = (
                    ServiceTokenRow.objects.using(alias)
                    .filter(business_id=job.requester_service_token_id)
                    .first()
                )
                if token is None:
                    raise denied
                actor = token.service_account_id
            return authorize_native_dataset(
                alias,
                settings,
                workspace_id,
                actor,
                subject["environmentVersionId"],
                document,
                resolve=resolve,
                service_account=job.has_requester_service_token_id,
            )

        config, secret = authorize(resolve=True)

        def current_binding() -> None:
            try:
                with transaction.atomic(using=alias):
                    InstallationRow.objects.using(alias).select_for_update().get(singleton_key=1)
                    current, _ = authorize()
                    if current != config:
                        raise denied
            finally:
                connections[alias].close()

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


class AssignedContent(NativeMachineAPIView):
    """只下载当前租约清单明确分配的完整制品，旧敏感源必须重新验证。"""

    lock_installation_on_read = True

    def get(self, request: Request, workspace_id: str, attempt_id: str, digest: str) -> Response:
        authority = require_native_attempt(
            request, attempt_id, native_attempt_header_proof(request), active=False
        )
        denied = Problem(404, "CONTENT_NOT_FOUND", "Content is not assigned to Attempt")
        if workspace_id != authority.workspace.business_id:
            raise denied
        state = native_state(request)
        attempt, job = authority.attempt, authority.job

        def load(identifier: str) -> bytes:
            return read_native_artifact(state.alias, workspace_id, identifier).content

        if job.kind in {"TEST", "VALIDATE"} and not job.required_capabilities.get(
            "connectedDatasets"
        ):
            original = job.snapshot_hash
            if job.kind == "TEST":
                case = _case(state.alias, authority)
                if case is None:
                    raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Missing original case")
                original = case.source_snapshot_hash
            if historical_dataset_source(_document(load(original))) is not None:
                raise Problem(
                    409,
                    "CONNECTED_REVALIDATION_REQUIRED",
                    "Historical assignment requires connected validation",
                )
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
    return {
        ("dataset-static", "POST"): StaticDataset.as_view(),
        ("dataset-http", "POST"): HttpDataset.as_view(configuration=settings),
        ("content", "GET"): AssignedContent.as_view(),
    }
