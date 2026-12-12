"""HTTP dataset preview checks edit and connection permission in a short transaction.

Outbound reads leave the original transaction and are revalidated on each page and at delivery.
"""

from collections.abc import Callable
from dataclasses import dataclass
from hmac import digest
from typing import Any

from asgiref.sync import sync_to_async
from django.db import connections, transaction
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.resources.datasets.policy import ConnectionScope, DatasetBinding
from srv.resources.datasets.request import fetch_rows, masked_preview, verify_signature
from srv.resources.native_drafts import editable_resource
from srv.resources.resource_references_orm import authorize_native_dataset
from srv.resources.services.resource import RESOURCE_BODY_LIMIT
from srv.table_queries.native_queries import read_native_sample, register_native_sample
from srv.transport.native_control import (
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.sorting import parse_sort
from srv.transport.pagination import Page
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import record_workspace_audit


class _HttpPreview(RequestSerializer[dict[str, Any]]):
    document = serializers.DictField()
    arguments = serializers.DictField()
    verifySignature = serializers.DictField(required=False)
    samplePage = serializers.DictField(required=False)


@dataclass
class _PreviewAccess:
    request: Request
    settings: Settings
    workspace_id: str
    resource_id: str
    document: dict[str, Any]
    sample: dict[str, Any] | None
    digest: str

    def authorized(self, *, resolve: bool = False) -> tuple[WorkspaceRow, DatasetBinding]:
        """Recheck the resource and its connection against the current employee."""
        workspace, resource = editable_resource(self.request, self.workspace_id, self.resource_id)
        if resource.kind != "DATASET":
            raise Problem(422, "DATASET_UNAVAILABLE", "Dataset cannot be previewed")
        bound = authorize_native_dataset(
            native_state(self.request).alias,
            self.settings,
            ConnectionScope(
                self.workspace_id,
                native_employee(self.request).business_id,
                self.document["source"].get("environmentVersionId"),
            ),
            self.document,
            resolve=resolve,
        )
        return workspace, bound

    def validate_current(self, output: dict[str, Any] | None = None) -> dict[str, Any] | None:
        """Reauthenticate before each upstream page and before recording the final preview."""
        try:
            with connections[native_state(self.request).alias].cursor() as cursor:
                cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            with transaction.atomic(using=native_state(self.request).alias):
                EmployeeAuthentication().authenticate(self.request)
                workspace, _ = self.authorized()
                if output is None:
                    return None
                record_workspace_audit(
                    self.request, workspace, "dataset.http.previewed", self.resource_id
                )
                if self.sample is None:
                    return output
                context = register_native_sample(
                    self.request, self.workspace_id, self.digest, output["sample"]
                )
                return {"rowCount": output["rowCount"], "context": context}
        finally:
            connections[native_state(self.request).alias].close()


class HttpDatasetPreview(NativeAPIView):
    """Preview returns the mapped row count and redacted samples.

    Sample pages are read through a private context and the same input digest; signature simulation
    returns separately.
    """

    configuration: Settings | None = None
    body_limit = RESOURCE_BODY_LIMIT
    lock_installation_on_write = False
    read_committed = True

    def post(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """After validating current resource and connection authorization, read redacted samples or verify signatures.

        An existing sample page may also be read directly by context ID and revision.
        """
        assert self.configuration is not None
        settings = self.configuration
        data = self.body(request, "HttpDatasetPreviewRequest", _HttpPreview)
        document, arguments = data["document"], data["arguments"]
        sample = data.get("samplePage")
        scope = digest(
            settings.signing_key.get_secret_value().encode(),
            canonical_bytes([resource_id, document, arguments]),
            "sha256",
        ).hex()
        access = _PreviewAccess(
            request, settings, workspace_id, resource_id, document, sample, scope
        )
        if sample is not None and "id" in sample:
            access.authorized()
            page = Page(
                sample.get("page", 1),
                sample.get("size", 25),
                sample.get("q", "").strip(),
                parse_sort(sample.get("sort"), {"position": "position"}),
            )
            return Response(
                read_native_sample(
                    request, workspace_id, sample["id"], sample["revision"], page, scope
                )
            )

        return _read_preview(access, data)


def _read_preview(access: _PreviewAccess, data: dict[str, Any]) -> Response:
    _, (connection, secret) = access.authorized(resolve=True)
    payload = Response()

    async def recheck() -> None:
        await sync_to_async(access.validate_current)()

    async def preview() -> None:
        if "verifySignature" in data:
            result = verify_signature(
                connection, data["arguments"], secret, data["verifySignature"]
            )
        else:
            result = masked_preview(
                await fetch_rows(connection, data["arguments"], secret, recheck=recheck)
            )
        payload.data = await sync_to_async(access.validate_current)(result)

    native_state(access.request).after_commit = preview
    return payload


def http_preview_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the preview operation accepting dataset definitions and parameters on the production Django POST path.

    The current connection configuration is injected.
    """
    return {("http-preview", "POST"): HttpDatasetPreview.as_view(configuration=settings)}
