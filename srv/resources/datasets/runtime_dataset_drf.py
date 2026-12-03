"""执行侧读取以当前设备租约、围栏和冻结来源为范围，分别交付静态输入、在线数据与分配制品。"""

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
from srv.resources.datasets.policy import DatasetBinding
from srv.resources.datasets.request import fetch_rows
from srv.resources.datasets.services.connected_datasets import (
    FrozenDatasetCase,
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
    """在同一事务核对执行来源与设备授权，按冻结选择返回验证源、数据集版本或当前矩阵行的规范字节。"""

    def post(self, request: Request, attempt_id: str) -> Response:
        """校验设备和尝试证明，按选择项恢复已有冻结数据，受管校验设备和活跃执行设备分别遵循各自门禁。"""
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
        # Django 实例的外键描述符已解析绑定设备，类属性上的 ForeignKey 仅定义数据库列。
        # pylint: disable-next=no-member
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
    """实时采样在每页、允许的重试和返回前重新核对租约与批准连接，等待网络时释放数据库连接。"""

    configuration: Settings | None = None
    body_limit = 65536
    lock_installation_on_read = True
    lock_installation_on_write = False

    def post(self, request: Request, attempt_id: str) -> Response:
        """验证冻结用例绑定的 HTTP 版本及发起者权限，再获取实时映射行并返回源版本和采样时间。"""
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
                # Django 从当前作业行取出 JSON 对象，Pylint 推断的 JSONField 仅用于模型声明。
                # pylint: disable-next=no-member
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
                # 当前作业行的 JSON 已由 Django 解码，使用冻结能力中的环境版本复核采样所属的执行输入。
                # pylint: disable-next=no-member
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
                    lock_native_installation(alias)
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
    """制品下载限制在当前租约清单的冻结摘要范围，含有完整数据的历史来源须先走联网重校验。"""

    lock_installation_on_read = True

    def get(self, request: Request, workspace_id: str, attempt_id: str, digest: str) -> Response:
        """核对尝试证明和路径工作区，再按冻结清单与编译文件列表限定摘要，成功返回二进制制品。"""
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

        # Django 读取作业的 JSONField 后交付字典，使用其中的冻结编译标志决定兼容路径。
        # pylint: disable-next=no-member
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
    """装配尝试的静态数据、在线数据和制品下载回调，向实时采样入口注入部署批准的连接配置。"""
    return {
        ("dataset-static", "POST"): StaticDataset.as_view(),
        ("dataset-http", "POST"): HttpDataset.as_view(configuration=settings),
        ("content", "GET"): AssignedContent.as_view(),
    }
