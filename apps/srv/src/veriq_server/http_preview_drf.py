"""HTTP 数据集预览以短事务确认当前授权，出站读取与回提交均重新核验。"""

from collections.abc import Callable
from hmac import digest
from typing import Any

from asgiref.sync import sync_to_async
from django.db import connections, transaction
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .contracts import canonical_bytes
from .control_orm import WorkspaceRow
from .datasets.policy import DatasetBinding
from .datasets.request import fetch_rows, masked_preview, verify_signature
from .native_control import EmployeeAuthentication, NativeAPIView, native_employee, native_state
from .pagination import Page
from .resource_drf import editable_resource
from .resource_references_orm import authorize_native_dataset
from .service import Problem
from .services.resource import RESOURCE_BODY_LIMIT
from .settings import Settings
from .table_query_drf import read_native_sample, register_native_sample
from .workspace_drf import record_workspace_audit


class _HttpPreview(serializers.Serializer[dict[str, Any]]):
    document = serializers.DictField()
    arguments = serializers.DictField()
    verifySignature = serializers.DictField(required=False)
    samplePage = serializers.DictField(required=False)


def _authorized(
    request: Request,
    settings: Settings,
    workspace_id: str,
    resource_id: str,
    document: dict[str, Any],
    *,
    resolve: bool = False,
) -> tuple[WorkspaceRow, DatasetBinding]:
    workspace, resource = editable_resource(request, workspace_id, resource_id)
    if resource.kind != "DATASET":
        raise Problem(422, "DATASET_UNAVAILABLE", "Dataset cannot be previewed")
    bound = authorize_native_dataset(
        native_state(request).alias,
        settings,
        workspace_id,
        native_employee(request).business_id,
        document["source"].get("environmentVersionId"),
        document,
        resolve=resolve,
    )
    return workspace, bound


class HttpDatasetPreview(NativeAPIView):
    """只交付受当前权限保护的统计和脱敏样本，样本可直接按页读取。"""

    configuration: Settings | None = None
    body_limit = RESOURCE_BODY_LIMIT
    lock_installation_on_write = False
    read_committed = True

    def post(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        assert self.configuration is not None
        settings = self.configuration
        data = self.body(request, "HttpDatasetPreviewRequest", _HttpPreview)
        state = native_state(request)
        document, arguments = data["document"], data["arguments"]
        sample = data.get("samplePage")
        scope = digest(
            settings.signing_key.get_secret_value().encode(),
            canonical_bytes([resource_id, document, arguments]),
            "sha256",
        ).hex()
        if sample is not None and "id" in sample:
            _authorized(request, settings, workspace_id, resource_id, document)
            page = Page(sample.get("page", 1), sample.get("size", 25), sample.get("q", "").strip())
            return Response(
                read_native_sample(
                    request, workspace_id, sample["id"], sample["revision"], page, scope
                )
            )

        _, (connection, secret) = _authorized(
            request,
            settings,
            workspace_id,
            resource_id,
            document,
            resolve=True,
        )
        payload = Response()

        def validate_current(output: dict[str, Any] | None = None) -> dict[str, Any] | None:
            try:
                with connections[state.alias].cursor() as cursor:
                    cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                with transaction.atomic(using=state.alias):
                    EmployeeAuthentication().authenticate(request)
                    workspace, _ = _authorized(
                        request, settings, workspace_id, resource_id, document
                    )
                    if output is None:
                        return None
                    record_workspace_audit(
                        request, workspace, "dataset.http.previewed", resource_id
                    )
                    if sample is None:
                        return output
                    context = register_native_sample(request, workspace_id, scope, output["sample"])
                    return {"rowCount": output["rowCount"], "context": context}
            finally:
                connections[state.alias].close()

        async def recheck() -> None:
            await sync_to_async(validate_current)()

        async def preview() -> None:
            if "verifySignature" in data:
                result = verify_signature(connection, arguments, secret, data["verifySignature"])
            else:
                result = masked_preview(
                    await fetch_rows(connection, arguments, secret, recheck=recheck)
                )
            payload.data = await sync_to_async(validate_current)(result)

        state.after_commit = preview
        return payload


def http_preview_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    return {("http-preview", "POST"): HttpDatasetPreview.as_view(configuration=settings)}
