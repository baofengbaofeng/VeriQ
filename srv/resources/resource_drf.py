"""Handle resource metadata, drafts, and fixed versions in the current workspace.

The validation entry reuses the publish closure, and the dependency catalog pages in the database.
"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.services.agent_form_receipts import FORM_ORIGIN_HEADER
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.services.local_compiler import local_compiler_for
from srv.persistence.db import Database
from srv.resources.datasets.import_parser import DatasetSubmissionParser
from srv.resources.models import ResourceDraftRow
from srv.resources.native_drafts import (
    create_draft_resource,
    editable_resource,
    record_resource_form,
    update_draft_resource,
    workspace_resource,
    workspace_resource_draft,
)
from srv.resources.services.draft_commands_orm import update_resource_metadata
from srv.resources.services.resource import (
    DATASET_WRITE_BODY_LIMIT,
    SnapshotTarget,
    document_hash,
    job_dto,
    read_resource_write,
)
from srv.resources.services.resource_queries import (
    RESOURCE_STATUSES,
    VERSION_OPTION_KINDS,
    ResourceFilters,
    draft_representation,
    get_workspace_version,
    list_resource_dependents,
    list_resource_versions,
    resource_metadata,
    resource_version_representation,
)
from srv.resources.services.validation_orm import (
    enqueue_resource_validation,
    freeze_validation_draft,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, enums
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class ResourceUpdate(RequestSerializer[Any]):
    """The resource update body contains the display name and optional archive state.

    The original business key and published version identity continue to come from persistent
    records.
    """

    name = serializers.CharField(trim_whitespace=False)
    archived = serializers.BooleanField(required=False)


class ResourceCreate(RequestSerializer[Any]):
    """The resource creation body specifies kind, display name, business key, and working copy.

    Callers may provide a stable draft ID to support replay.
    """

    kind = serializers.CharField(trim_whitespace=False)
    key = serializers.CharField(trim_whitespace=False)
    name = serializers.CharField(trim_whitespace=False)
    content = serializers.DictField()
    clientDraftId = serializers.CharField(trim_whitespace=False, required=False)


class ResourceDraftWrite(RequestSerializer[Any]):
    """Saving the working copy submits the observed revision and full resource document.

    The domain layer checks the revision, resource kind, and reference boundaries.
    """

    revision = serializers.IntegerField()
    content = serializers.DictField()


class ValidationRequest(RequestSerializer[Any]):
    """The validation request submits the draft revision and preview source digest.

    Enqueue recomputes the closure and compares the source, using the actually frozen input as the
    job basis.
    """

    revision = serializers.IntegerField()
    sourceHash = serializers.CharField(trim_whitespace=False)


class ResourceDetails(NativeAPIView):
    """Read the resource header or change name and archive state in the authorized workspace.

    Updating environment resources additionally requires environment management capability.
    """

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """First check current workspace view permission.

        Then read fixed fields such as the target resource's public metadata and latest published
        version pointer.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        return Response(resource_metadata(workspace_resource(request, workspace_id, resource_id)))

    def patch(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """Verify edit permission and resource-kind permission in a writable workspace.

        Update the name or archive state and write the result audit in this transaction.
        """
        data = self.body(request, "ResourceUpdate", ResourceUpdate)
        authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        row = workspace_resource(request, workspace_id, resource_id)
        if row.kind == "ENVIRONMENT":
            authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        changed = update_resource_metadata(
            native_state(request).alias,
            native_employee(request).business_id,
            row,
            data["name"],
            data.get("archived"),
        )
        if changed and FORM_ORIGIN_HEADER in request.headers:
            record_resource_form(
                request,
                workspace_resource_draft(request, workspace_id, resource_id),
                "resource.updated",
            )
        return Response(resource_metadata(row))


def _draft_response(row: ResourceDraftRow) -> Response:
    return Response(draft_representation(row))


class _ResourceWriter(NativeAPIView):
    parser_classes = [DatasetSubmissionParser]
    config: Settings | None = None
    body_limit = DATASET_WRITE_BODY_LIMIT

    def write_body(
        self, request: Request, schema: str, serializer: type[serializers.Serializer[Any]]
    ) -> dict[str, Any]:
        """Share the request body size bound for creation and draft writes.

        Parse the body with the specified public contract and DRF serializer.
        """
        return read_resource_write(
            len(request.body), lambda: self.body(request, schema, serializer)
        )


class CreateResource(_ResourceWriter):
    """Create the resource and first working copy in the same native transaction.

    Check edit or environment management permission by kind and return the new resource data.
    """

    def post(self, request: Request, workspace_id: str) -> Response:
        """After validating the body and current workspace capabilities, create the resource and first draft.

        The business key, source request, and applicable form receipt are preserved.
        """
        data = self.write_body(request, "ResourceCreate", ResourceCreate)
        kind = data["kind"]
        permission = Permission.MANAGE_ENVIRONMENT if kind == "ENVIRONMENT" else Permission.EDIT
        workspace = authorize_workspace(request, workspace_id, permission, write=True)
        resource = create_draft_resource(request, workspace, data, self.config)
        return Response(resource_metadata(resource), status=201)


class ResourceDraftDetails(_ResourceWriter):
    """Read the working copy for the authorized resource.

    Saving rechecks the expected revision and document content, avoiding overwrite of another
    successful edit.
    """

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """After confirming workspace view permission and resource ownership, emit the current draft.

        It includes the revision, full body, and a content digest for later comparison.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        row = workspace_resource_draft(request, workspace_id, resource_id)
        return _draft_response(row)

    def put(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """Save the current draft under the employee's writable workspace authorization.

        The request revision prevents lost concurrent results; the updated draft is returned.
        """
        data = self.write_body(request, "DraftWrite", ResourceDraftWrite)
        workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        row = update_draft_resource(
            request,
            workspace,
            resource_id,
            data["revision"],
            data["content"],
            self.config,
        )
        return _draft_response(row)


class ValidationPreview(NativeAPIView):
    """Preview and actual validation use the same pre-publish closure-freezing rules.

    Compute the original source digest and candidate IDs for the enqueue request to compare.
    """

    config: Settings | None = None
    database: Database | None = None

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """Freeze the validation preview from the current resource and exact draft.

        Return candidate versions, document digest, frozen source digest, and the configured engine
        version.
        """
        assert self.config is not None
        authorize_workspace(request, workspace_id, Permission.VIEW)
        resource = workspace_resource(request, workspace_id, resource_id)
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        target = SnapshotTarget(
            workspace_id,
            resource_id,
            resource.kind,
            draft.revision,
            draft.document_json,
        )
        snapshot = freeze_validation_draft(
            native_state(request).alias,
            self.config,
            native_employee(request).business_id,
            target,
        )
        return Response(
            {
                "resourceId": resource_id,
                "revision": draft.revision,
                "candidateVersionId": snapshot["validationTarget"]["versionId"],
                "documentHash": document_hash(draft.document_json),
                "sourceHash": snapshot["sourceHash"],
                "engineVersion": self.config.validation_engine_version,
            }
        )

    def post(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """Compare the current draft revision and newly computed source digest in the write transaction.

        Register the validation job, audit, and form receipt for the same input.
        """
        assert self.config is not None and self.database is not None
        data = self.body(request, "ValidationRequest", ValidationRequest)
        _, resource = editable_resource(request, workspace_id, resource_id)
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        if draft.revision != data["revision"]:
            raise Problem(409, "STALE_REVISION", "Draft revision changed; reload the draft")
        state = native_state(request)
        employee = native_employee(request).business_id
        engine = self.config.validation_engine_version
        snapshot = freeze_validation_draft(
            state.alias,
            self.config,
            employee,
            SnapshotTarget(
                workspace_id, resource_id, resource.kind, draft.revision, draft.document_json
            ),
        )
        if snapshot["sourceHash"] != data["sourceHash"]:
            raise Problem(
                409, "STALE_SOURCE_HASH", "Validation source changed; refresh validation preview"
            )
        local = local_compiler_for(self.database, engine)
        job, created = enqueue_resource_validation(
            state.alias,
            employee,
            workspace_id,
            resource_id,
            draft.revision,
            engine,
            snapshot,
            local,
        )
        if created:
            if local is not None:

                async def notify() -> None:
                    local.notify_queued()

                state.after_commit = notify
            record_resource_form(request, draft, "resource.validation_queued")
        return Response(job_dto(job), status=202)


class ResourceVersions(NativeAPIView):
    """View permission covers this resource's fixed version history.

    The catalog pages stably by version sequence and keeps immutable publish source information.
    """

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """After limiting to the approved workspace and parent resource, search by business ID or version number.

        Compute the match total and return the target page ordered by sequence.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        page = Page.read(DjangoQueryArguments(request.query_params))
        return Response(
            list_resource_versions(
                native_state(request).alias, workspace_id, resource_id, page, include_content=True
            )
        )


class ResourceVersionDetails(NativeAPIView):
    """Exact version reads require workspace, parent resource, and version ID to match.

    Read the retained published document and associated receipt.
    """

    def get(
        self, request: Request, workspace_id: str, resource_id: str, version_id: str
    ) -> Response:
        """Check workspace access and target resource ownership.

        Read the explicitly specified immutable version record from the same resource's version set.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        row = get_workspace_version(
            native_state(request).alias, workspace_id, resource_id, version_id
        )
        return Response(resource_version_representation(row))


class ResourceDependents(NativeAPIView):
    """Reverse-look up other resources in the workspace that reference the target through version dependencies.

    It uses a searchable public metadata catalog.
    """

    def get(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """First authenticate the target resource scope.

        Then find source resources in the database along target versions and reverse dependencies,
        applying kind, current status and search filters before counting and paging.
        """
        authorize_workspace(request, workspace_id, Permission.VIEW)
        workspace_resource(request, workspace_id, resource_id)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "dependents")
        kinds = enums(args, "kinds", VERSION_OPTION_KINDS, multiple=True)
        if len(kinds) > len(VERSION_OPTION_KINDS):
            raise Problem(400, "INVALID_FILTER", "Invalid kinds filter")
        status = next(iter(enums(args, "status", RESOURCE_STATUSES)), None)
        return Response(
            list_resource_dependents(
                native_state(request).alias,
                workspace_id,
                resource_id,
                page,
                filters=ResourceFilters(kinds=tuple(kinds), statuses=(status,) if status else ()),
            )
        )


def resource_views(
    config: Settings, db: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Assemble resource creation, detail, working copy, validation, and version dependency entry points.

    Runtime dependencies are injected into views that freeze or enqueue.
    """
    detail = ResourceDetails.as_view()
    draft = ResourceDraftDetails.as_view(config=config)
    validation = ValidationPreview.as_view(config=config, database=db)
    return {
        ("resources", "POST"): CreateResource.as_view(config=config),
        ("resource", "GET"): detail,
        ("resource", "PATCH"): detail,
        ("draft", "GET"): draft,
        ("draft", "PUT"): draft,
        ("validation-preview", "GET"): validation,
        ("validate", "POST"): validation,
        ("versions", "GET"): ResourceVersions.as_view(),
        ("version", "GET"): ResourceVersionDetails.as_view(),
        ("dependents", "GET"): ResourceDependents.as_view(),
    }
