"""读取已授权的展示数据与历史并在两次授权之间访问原始证据存储。"""

import json
from collections.abc import Callable
from hashlib import sha256
from typing import Any

from asgiref.sync import sync_to_async
from cryptography.exceptions import InvalidTag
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

from .artifact_orm import native_artifact_store
from .auth.authorization import Permission
from .auth.oauth import OAuthVerifier
from .control_orm import (
    ArtifactPublicationRow,
    ArtifactRow,
    AttemptEventRow,
    AttemptRow,
    AttemptUploadRow,
    CredentialVersionRow,
    InstallationRow,
    JobRow,
    OfflineAttemptRow,
    OfflineImportRow,
    OfflineImportUploadRow,
    WorkspaceRow,
)
from .credentials.crypto import EncryptedValue
from .credentials.service import configured_keyring
from .native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from .pagination import Page
from .run_drf import authorized_run
from .service import Problem
from .services.artifact import (
    listed_offline_artifact,
    verify,
)
from .services.report import (
    display_case,
    display_environment,
    display_labels,
    project_offline_history,
    project_online_history,
)
from .settings import Settings
from .workspace_drf import authorize_workspace, record_workspace_audit


def _online_attempt(alias: str, workspace_id: str, attempt_id: str) -> AttemptRow | None:
    return (
        AttemptRow.objects.using(alias)
        .filter(workspace_id=workspace_id, business_id=attempt_id)
        .first()
    )


def _offline_attempt(alias: str, workspace_id: str, attempt_id: str) -> OfflineAttemptRow | None:
    return (
        OfflineAttemptRow.objects.using(alias)
        .filter(workspace_id=workspace_id, business_id=attempt_id)
        .first()
    )


def _check_retention(facts: dict[str, Any]) -> None:
    if facts.get("metadataExpiredAt"):
        raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")


def _require_online_attempt(alias: str, workspace_id: str, attempt_id: str) -> AttemptRow:
    attempt = _online_attempt(alias, workspace_id, attempt_id)
    if attempt is None:
        raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
    _check_retention(attempt.facts)
    return attempt


def _inline_artifact(alias: str, workspace_id: str, digest: str) -> ArtifactRow:
    row = (
        ArtifactRow.objects.using(alias)
        .filter(workspace_id=workspace_id, sha256=digest, has_content=True, has_expired_at=False)
        .first()
    )
    if (
        row is None
        or row.size_bytes != len(row.content)
        or sha256(row.content).hexdigest() != digest
    ):
        raise Problem(409, "INVALID_ARTIFACT", "Immutable artifact missing or corrupt")
    return row


def _secret_values(
    alias: str, settings: Settings, workspace_id: str, snapshot: dict[str, Any]
) -> tuple[set[str], bool]:
    values: set[str] = set()

    def collect(value: Any) -> None:
        if isinstance(value, str) and value:
            values.add(value)
        elif isinstance(value, list):
            for item in value:
                collect(item)
        elif isinstance(value, dict):
            for item in value.values():
                collect(item)

    pins = snapshot.get("secretVersions", [])
    try:
        ring = configured_keyring(settings)
        for pin in pins:
            row = (
                CredentialVersionRow.objects.using(alias)
                .filter(
                    workspace_id=workspace_id,
                    business_id=pin["versionId"],
                    secret_ref=pin["secretRef"],
                )
                .first()
            )
            if row is None:
                return set(), False
            collect(
                ring.decrypt(
                    workspace_id,
                    row.secret_ref,
                    row.business_id,
                    EncryptedValue(row.key_id, row.nonce, row.ciphertext),
                )
            )
    except (ValueError, KeyError, InvalidTag):
        return set(), False
    return values, True


def attempt_history(
    alias: str,
    config: Settings,
    workspace: WorkspaceRow,
    attempt_id: str,
    after: int,
    limit: int = 100,
    byte_budget: int = 1024 * 1024,
) -> dict[str, Any]:
    """读取已授权工作区尝试的有界历史，普通读取与报告流共享投影。"""
    offline = _offline_attempt(alias, workspace.business_id, attempt_id)
    if offline is not None:
        _check_retention(offline.facts)
        return project_offline_history(
            offline.document["events"][after : after + limit + 1],
            attempt_id,
            after,
            limit,
            byte_budget,
        )

    attempt = _require_online_attempt(alias, workspace.business_id, attempt_id)
    rows = (
        AttemptEventRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            attempt_id=attempt.business_id,
            sequence__gt=after,
        )
        .order_by("sequence")
        .values_list("document", flat=True)[: limit + 1]
    )
    secrets: set[str]
    try:
        archive = _inline_artifact(alias, workspace.business_id, attempt.snapshot_hash)
        snapshot = json.loads(archive.content)
    except (Problem, ValueError):
        secrets, available = set(), False
    else:
        secrets, available = _secret_values(alias, config, workspace.business_id, snapshot)
    return project_online_history(list(rows), secrets, available, after, limit, byte_budget)


class _EvidenceRead(NativeAPIView):
    lock_installation_on_read = True
    config: Settings | None = None


class _History(_EvidenceRead):
    def get(self, request: Request, workspace_id: str, attempt_id: str) -> Response:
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
        workspace, run = authorized_run(request, workspace_id, run_id)
        alias = native_state(request).alias
        if run.source == "OFFLINE_IMPORT":
            offline = _offline_attempt(alias, workspace.business_id, attempt_id)
            if offline is None:
                raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
            imported = (
                OfflineImportRow.objects.using(alias)
                .filter(
                    workspace_id=workspace.business_id,
                    business_id=offline.import_id,
                    run_id=run_id,
                )
                .first()
            )
            if imported is None:
                raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found in Run")
            _check_retention(offline.facts)
            return Response(
                {
                    "display": None,
                    "metadataStatus": "REDACTED",
                    "environment": {
                        key: value
                        for key, value in imported.declared["actualEnvironment"].items()
                        if key in {"baseURL", "apiBaseURL", "locale", "timezone"}
                    },
                }
            )

        attempt = _online_attempt(alias, workspace.business_id, attempt_id)
        if attempt is None:
            raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
        if (
            not JobRow.objects.using(alias)
            .filter(
                workspace_id=workspace.business_id,
                business_id=attempt.job_id,
                kind="TEST",
                has_run_id=True,
                run_id=run_id,
            )
            .exists()
        ):
            raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found in this Run")
        _check_retention(attempt.facts)

        def inline(digest: str) -> ArtifactRow:
            return _inline_artifact(alias, workspace.business_id, digest)

        snapshot = json.loads(inline(attempt.snapshot_hash).content)
        assert self.config is not None
        secrets, available = _secret_values(alias, self.config, workspace.business_id, snapshot)
        result = display_environment(snapshot, secrets, available)
        if not available:
            return Response({**result, "metadataStatus": "REDACTED"})
        manifest = json.loads(inline(attempt.manifest_hash).content)
        if not manifest.get("compiledBundleSha256"):
            return Response(result)
        bundle = json.loads(inline(manifest["compiledBundleSha256"]).content)
        member = next(
            (file for file in bundle["files"] if file["path"] == "metadata/report-display.json"),
            None,
        )
        if member is None:
            return Response(result)
        artifact = inline(member["sha256"])
        if artifact.size_bytes != member["sizeBytes"]:
            raise Problem(409, "INVALID_ARTIFACT", "Report display size differs from descriptor")
        selected = display_case(json.loads(artifact.content), manifest["caseVersionId"])
        expected_member = next(
            (file for file in bundle["files"] if file["path"] == "metadata/expected-plans.json"),
            None,
        )
        if selected is None or expected_member is None:
            raise Problem(409, "INVALID_REPORT_DISPLAY", "Report case metadata is missing")
        expected = json.loads(inline(expected_member["sha256"]).content)
        return Response(display_labels(result, selected, expected, secrets))


class _Artifacts(_EvidenceRead):
    def get(self, request: Request, workspace_id: str, attempt_id: str) -> Response:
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
        return Response(page.result(data, total))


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
        _, artifact = _authorized_artifact(request, workspace_id, attempt_id, upload_id)
        state = native_state(request)
        assert self.config is not None
        store = native_artifact_store(state.alias, self.config, artifact.storage_backend)
        incarnation = artifact.storage_incarnation if artifact.has_storage_incarnation else None

        @sync_to_async
        def confirm() -> None:
            try:
                with transaction.atomic(using=state.alias):
                    InstallationRow.objects.using(state.alias).select_for_update().get(
                        singleton_key=1
                    )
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
    return {
        ("report-history", "GET"): _History.as_view(config=config),
        ("report-display", "GET"): _Display.as_view(config=config),
        ("report-artifacts", "GET"): _Artifacts.as_view(),
        ("report-artifact", "GET"): _Download.as_view(config=config, verifier=verifier),
    }
