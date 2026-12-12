"""Use the published version and its validation receipt to find the immutable compilation artifact.

Compiled source indexes and files are delivered only within the defined directory scope.
"""

from collections.abc import Callable
from json import loads
from typing import Any

from django.db.models import CharField, Exists, OuterRef, Q, QuerySet
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast
from django.http import HttpResponse, HttpResponseBase
from rest_framework.request import Request
from rest_framework.response import Response

from srv.reports.artifact_orm import read_native_artifact
from srv.accounts.auth.authorization import Permission
from srv.execution.models import JobRow
from srv.resources.models import ResourceRow, ResourceVersionRow, ValidationReceiptRow
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, text_filter
from srv.core.problem import Problem
from srv.execution.services.compilation_provenance import validation_origin_matches
from srv.resources.datasets.services.connected_datasets import project_source
from srv.resources.services.resource_source import compilation_descriptor, generated_member
from srv.workspaces.native_access import authorize_workspace

_HEADERS = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
}


def _migrated_receipt(
    jobs: QuerySet[JobRow],
    receipts: QuerySet[ValidationReceiptRow],
    version: ResourceVersionRow,
    job: JobRow,
) -> ValidationReceiptRow:
    candidates = jobs.alias(
        origin=Cast(
            KeyTextTransform("publishedValidationJobId", "required_capabilities"), CharField()
        ),
        connected=Cast(KeyTextTransform("connectedDatasets", "required_capabilities"), CharField()),
    ).filter(
        business_id=OuterRef("job_id"),
        subject_id=OuterRef("resource_id"),
        origin=job.business_id,
        connected="2.0",
        snapshot_hash=job.snapshot_hash,
        kind="VALIDATE",
        state="FINISHED",
        has_outcome=True,
        outcome_value="PASSED",
        has_server_compile_expires_at=False,
    )
    server = Q(has_server_compilation_id=True, has_runtime_id=False, has_attempt_id=False) & Q(
        Exists(
            candidates.filter(
                has_server_compilation_id=True,
                server_compilation_id_value=OuterRef("server_compilation_id_value"),
                has_active_attempt_id=False,
            )
        )
    )
    device = Q(has_server_compilation_id=False, has_runtime_id=True, has_attempt_id=True) & Q(
        Exists(
            candidates.filter(
                has_server_compilation_id=False,
                has_active_attempt_id=True,
                active_attempt_id_value=OuterRef("attempt_id_value"),
            )
        )
    )
    row = (
        receipts.filter(
            compiler_trust="MANAGED",
            resource_id=version.resource_id,
            revision=version.draft_revision,
            source_hash=version.source_hash,
            engine_version=version.engine_version,
        )
        .filter(server | device)
        .order_by("business_id")
        .first()
    )
    if row is None:
        raise Problem(
            409, "CONNECTED_REVALIDATION_REQUIRED", "Published source requires connected validation"
        )
    return row


def _published_descriptor(
    alias: str, workspace_id: str, resource_id: str, version_id: str
) -> dict[str, Any]:
    """Resolve the exact published version and verify the originating compilation receipt."""
    if (
        not ResourceRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            business_id=resource_id,
        )
        .exists()
    ):
        raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
    version = (
        ResourceVersionRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            resource_id=resource_id,
            business_id=version_id,
        )
        .defer("document_json")
        .first()
    )
    if version is None:
        raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
    receipts = ValidationReceiptRow.objects.using(alias).filter(workspace_id=workspace_id)
    receipt = receipts.filter(
        business_id=version.receipt_id,
        resource_id=resource_id,
        revision=version.draft_revision,
        source_hash=version.source_hash,
        engine_version=version.engine_version,
    ).first()
    invalid = Problem(409, "INVALID_RECEIPT", "Published compilation provenance is unavailable")
    if receipt is None:
        raise invalid
    jobs = JobRow.objects.using(alias).filter(workspace_id=workspace_id)
    job = jobs.filter(business_id=receipt.job_id).first()
    if job is None:
        raise Problem(404, "JOB_NOT_FOUND", "Job not found")
    if not validation_origin_matches(job, receipt):
        raise invalid
    frozen = loads(read_native_artifact(alias, workspace_id, job.snapshot_hash).content)
    retained = (
        {key: value for key, value in frozen.items() if key != "validationTarget"}
        if frozen["entryCaseVersionIds"]
        else frozen
    )
    expected = project_source(retained)
    if expected is not retained and not job.required_capabilities.get("connectedDatasets"):
        receipt = _migrated_receipt(jobs, receipts, version, job)
    return compilation_descriptor(
        read_native_artifact(alias, workspace_id, receipt.compiled_bundle_sha256).content,
        receipt.compiled_bundle_sha256,
        version.source_hash,
        version.engine_version,
        frozen=frozen,
        connected=expected if expected is not retained else None,
    )


def _compiled_page(request: Request, metadata: dict[str, Any]) -> Response:
    """Page only the files in the validated descriptor while preserving its digest."""
    args = DjangoQueryArguments(request.query_params)
    page = Page.read(args, "sources")
    exact = text_filter(args, "exactPath", maximum=512)
    files = sorted(
        (
            row
            for row in metadata["files"]
            if (exact is None or row["path"] == exact) and page.q.lower() in row["path"].lower()
        ),
        key=lambda row: row["path"],
    )
    if page.sort:
        files.sort(key=lambda row: row["sizeBytes"], reverse=page.sort[0] == "-sizeBytes")
    offset = (page.page - 1) * page.size
    payload = page.result(files[offset : offset + page.size], len(files))
    payload["descriptorSha256"] = metadata["descriptorSha256"]
    return Response(payload, headers=_HEADERS)


class CompiledSource(NativeAPIView):
    """Check the resource workspace, frozen version, and compilation receipt.

    Return the permitted file manifest or the specified plain-text source to the current employee.
    """

    paginate = False

    def get(
        self, request: Request, workspace_id: str, resource_id: str, version_id: str
    ) -> Response:
        """Verify employee view permission, the associated receipt, and the artifact digest.

        Read the permitted manifest file or deliver source bytes for an exact path.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        state = native_state(request)
        metadata = _published_descriptor(state.alias, workspace_id, resource_id, version_id)
        if self.paginate:
            return _compiled_page(request, metadata)
        path = request.query_params.get("path")
        if path is None:
            return Response(metadata, headers=_HEADERS)
        member = generated_member(metadata, path)
        artifact = read_native_artifact(state.alias, workspace_id, member["sha256"])
        if artifact.size_bytes != member["sizeBytes"]:
            raise Problem(409, "INVALID_ARTIFACT", "Compiled source length is inconsistent")

        async def raw() -> HttpResponseBase:
            return HttpResponse(
                artifact.content, content_type="text/plain; charset=utf-8", headers=_HEADERS
            )

        state.after_commit = raw
        return Response()


def compiled_source_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Bind published resource compiled-source reads to a production GET operation.

    The association constraints of published version and current workspace are preserved.
    """
    return {
        ("compiled-files", "GET"): CompiledSource.as_view(paginate=True),
        ("compiled-source", "GET"): CompiledSource.as_view(),
    }
