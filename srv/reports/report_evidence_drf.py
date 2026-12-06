"""Read authorized presentation data and history and access raw evidence storage between authorizations."""

from collections.abc import Callable
from typing import Any

from asgiref.sync import sync_to_async
from django.db import connections, transaction
from django.db.models import (
    BooleanField,
    Exists,
    F,
    Func,
    JSONField,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
    Value,
)
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import JSONObject, Lower
from django.http import HttpResponse
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.oauth import OAuthVerifier
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.models import AttemptRow
from srv.execution.native_run_access import authorized_run
from srv.persistence.django_orm import lock_native_installation
from srv.reports.artifact_orm import native_artifact_store
from srv.reports.models import (
    ArtifactPublicationRow,
    ArtifactRow,
    AttemptUploadRow,
    OfflineImportRow,
    OfflineImportUploadRow,
)
from srv.reports.services.artifact import listed_offline_artifact, verify
from srv.reports.services.attempt_evidence_orm import (
    _offline_attempt,
    _require_online_attempt,
    attempt_display,
    attempt_history,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _EvidenceRead(NativeAPIView):
    lock_installation_on_read = True
    config: Settings | None = None


class _History(_EvidenceRead):
    def get(self, request: Request, workspace_id: str, attempt_id: str) -> Response:
        """Validate integer bounds of the public event sequence and check employee workspace read permission.

        Then read the attempt's event history after the confirmed sequence.
        """
        raw = request.query_params.get("after", "0").strip()
        if not raw.isascii() or not raw.isdecimal() or len(raw) > 16 or int(raw) > 9007199254740991:
            raise Problem(400, "INVALID_CURSOR", "Invalid event sequence")
        after = int(raw)
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        assert self.config is not None
        return Response(
            attempt_history(native_state(request).alias, self.config, workspace, attempt_id, after)
        )


class _Display(_EvidenceRead):
    def get(self, request: Request, workspace_id: str, run_id: str, attempt_id: str) -> Response:
        """Show only attempt data agreed to belong to this run.

        Online attempts read labels from frozen material; offline imports return only permitted
        redacted environment fields.
        """
        workspace, run = authorized_run(request, workspace_id, run_id)
        alias = native_state(request).alias
        assert self.config is not None
        return Response(attempt_display(alias, self.config, workspace, run, attempt_id))


class _Artifacts(_EvidenceRead):
    def get(self, request: Request, workspace_id: str, attempt_id: str) -> Response:
        """First limit to the authorized workspace, attempt, and retention state.

        Filter and page among registered artifacts that actually exist; the list returns only
        evidence metadata.
        """
        page = Page.read(DjangoQueryArguments(request.query_params))
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        offline = _offline_attempt(alias, workspace.business_id, attempt_id)
        uploads: QuerySet[AttemptUploadRow] | QuerySet[OfflineImportUploadRow]
        if offline is None:
            _require_online_attempt(alias, workspace.business_id, attempt_id)
            uploads = (
                AttemptUploadRow.objects.using(alias)
                .filter(
                    workspace_id=workspace.business_id,
                    attempt_id=attempt_id,
                    complete=True,
                )
                .defer("content")
                .annotate(kind_value=KeyTextTransform("kind", "metadata_json"))
            )
        else:
            if "metadataExpiredAt" in offline.facts:
                raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
            imported = (
                OfflineImportRow.objects.using(alias)
                .filter(workspace_id=workspace.business_id, business_id=offline.import_id)
                .first()
            )
            if imported is None:
                return Response(page.result([], 0))
            uploads = (
                OfflineImportUploadRow.objects.using(alias)
                .filter(
                    workspace_id=workspace.business_id,
                    local_attempt_id=offline.local_attempt_id,
                    local_run_id=imported.local_run_id,
                    bundle_id=imported.bundle_id,
                    state="COMPLETE",
                )
                .annotate(kind_value=F("kind"))
                .filter(
                    Func(
                        Value(offline.document, output_field=JSONField()),
                        JSONObject(
                            path=F("path"),
                            sha256=F("sha256"),
                            sizeBytes=F("size_bytes"),
                            kind=F("kind"),
                        ),
                        Value("$.artifacts"),
                        function="JSON_CONTAINS",
                        output_field=BooleanField(),
                    )
                )
            )
        evidence = ArtifactRow.objects.using(alias).filter(
            workspace_id=workspace.business_id,
            sha256=OuterRef("sha256"),
        )
        uploads = uploads.filter(Exists(evidence)).annotate(
            stored_expired=Subquery(evidence.values("has_expired_at")[:1])
        )
        if page.q:
            term = page.q.lower()
            uploads = uploads.alias(
                folded_id=Lower("business_id"),
                folded_sha=Lower("sha256"),
                folded_kind=Lower("kind_value"),
            ).filter(
                Q(folded_id__contains=term)
                | Q(folded_sha__contains=term)
                | Q(folded_kind__contains=term)
            )
        return Response(_artifact_page(uploads, attempt_id, page))


def _artifact_page(
    uploads: QuerySet[AttemptUploadRow] | QuerySet[OfflineImportUploadRow],
    attempt_id: str,
    page: Page,
) -> dict[str, Any]:
    total = uploads.count()
    offset = (page.page - 1) * page.size
    rows = uploads.order_by("business_id").values_list(
        "business_id",
        "sha256",
        "size_bytes",
        "kind_value",
        "has_expired_at",
        "stored_expired",
    )
    data = [
        {
            "id": upload_id,
            "attemptId": attempt_id,
            "sha256": digest,
            "sizeBytes": size,
            "kind": kind,
            "sensitivity": "CREDENTIAL_RESTRICTED",
            "state": "EXPIRED" if upload_expired or stored_expired else "AVAILABLE",
        }
        for upload_id, digest, size, kind, upload_expired, stored_expired in (
            rows[offset : offset + page.size] if offset < total else ()
        )
    ]
    return page.result(data, total)


def _authorized_artifact(
    request: Request, workspace_id: str, attempt_id: str, upload_id: str
) -> tuple[WorkspaceRow, ArtifactRow]:
    workspace = authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT)
    alias = native_state(request).alias
    offline = _offline_attempt(alias, workspace.business_id, attempt_id)
    upload: AttemptUploadRow | OfflineImportUploadRow | None
    if offline is None:
        if (
            not AttemptRow.objects.using(alias)
            .filter(workspace_id=workspace_id, business_id=attempt_id)
            .exists()
        ):
            raise Problem(404, "ARTIFACT_NOT_FOUND", "Artifact not found in this Attempt")
        upload = (
            AttemptUploadRow.objects.using(alias)
            .filter(
                workspace_id=workspace_id,
                business_id=upload_id,
                attempt_id=attempt_id,
                complete=True,
            )
            .defer("content")
            .first()
        )
        if upload is None:
            raise Problem(404, "ARTIFACT_NOT_FOUND", "Artifact not found in this Attempt")
    else:
        imported = (
            OfflineImportRow.objects.using(alias)
            .filter(workspace_id=workspace_id, business_id=offline.import_id)
            .first()
        )
        if imported is None:
            raise Problem(404, "ARTIFACT_NOT_FOUND", "Artifact not found in this Attempt")
        upload = (
            OfflineImportUploadRow.objects.using(alias)
            .filter(
                workspace_id=workspace_id,
                business_id=upload_id,
                bundle_id=imported.bundle_id,
                local_run_id=imported.local_run_id,
                local_attempt_id=offline.local_attempt_id,
                state="COMPLETE",
            )
            .first()
        )
        if upload is None or not listed_offline_artifact(offline.document, upload):
            raise Problem(404, "ARTIFACT_NOT_FOUND", "Artifact not found in this Attempt")
    artifact = (
        ArtifactRow.objects.using(alias)
        .filter(workspace_id=workspace_id, sha256=upload.sha256)
        .first()
    )
    if artifact is None and offline is None:
        raise Problem(409, "INVALID_ARTIFACT", "Artifact metadata missing")
    if (
        artifact is None
        or upload.has_expired_at
        or artifact.has_expired_at
        or (
            artifact.has_storage_incarnation
            and ArtifactPublicationRow.objects.using(alias)
            .filter(
                workspace_id=workspace_id, business_id=artifact.storage_incarnation, state="RETIRED"
            )
            .exists()
        )
    ):
        raise Problem(410, "ARTIFACT_EXPIRED", "Evidence retention has expired")
    return workspace, artifact


class _Download(_EvidenceRead):
    lock_installation_on_write = False
    verifier: OAuthVerifier | None = None

    def get(self, request: Request, workspace_id: str, attempt_id: str, upload_id: str) -> Response:
        """Read and verify artifact bytes, then recheck current employee and attempt permission.

        A binary attachment with private cache restrictions is returned only after the audit commits.
        """
        _, artifact = _authorized_artifact(request, workspace_id, attempt_id, upload_id)
        state = native_state(request)
        assert self.config is not None
        store = native_artifact_store(state.alias, self.config, artifact.storage_backend)
        incarnation = artifact.storage_incarnation if artifact.has_storage_incarnation else None

        @sync_to_async
        def confirm() -> None:
            try:
                with transaction.atomic(using=state.alias):
                    lock_native_installation(state.alias)
                    employee, _ = EmployeeAuthentication().authenticate(request)
                    if employee.business_id != native_employee(request).business_id:
                        raise Problem(
                            401, "AUTHENTICATION_REQUIRED", "Employee authorization has ended"
                        )
                    workspace, _ = _authorized_artifact(
                        request, workspace_id, attempt_id, upload_id
                    )
                    record_workspace_audit(
                        request, workspace, "artifact.download", target_id=upload_id
                    )
            finally:
                connections[state.alias].close()

        async def download() -> HttpResponse:
            if store is not None:
                content = await store.read(
                    workspace_id, artifact.sha256, artifact.size_bytes, incarnation
                )
            elif artifact.has_content:
                content = artifact.content
            else:
                raise Problem(409, "INVALID_ARTIFACT", "Artifact bytes missing")
            verify(content, artifact.sha256, artifact.size_bytes)
            if state.oauth_identity is not None:
                assert self.verifier is not None
                current = await self.verifier.verify(request.headers["Authorization"])
                if current != state.oauth_identity:
                    raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee authorization changed")
            await confirm()
            return HttpResponse(
                content,
                content_type="application/octet-stream",
                headers={
                    "Cache-Control": "private, no-store",
                    "Content-Security-Policy": "sandbox; default-src 'none'",
                    "Content-Disposition": f'attachment; filename="{upload_id}.bin"',
                },
            )

        state.after_commit = download
        return Response()


def report_evidence_views(
    config: Settings, verifier: OAuthVerifier | None
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register event history, presentation data, artifact list, and download routes.

    Each view limits data by report read permission; download performs independent second
    confirmation.
    """
    return {
        ("report-history", "GET"): _History.as_view(config=config),
        ("report-display", "GET"): _Display.as_view(config=config),
        ("report-artifacts", "GET"): _Artifacts.as_view(),
        ("report-artifact", "GET"): _Download.as_view(config=config, verifier=verifier),
    }
