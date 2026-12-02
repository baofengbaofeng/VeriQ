"""发布受验证的草稿修订，版本、依赖边和指针在同一工作区事务提交。"""

from collections.abc import Callable
from typing import Any

from asgiref.sync import async_to_sync, sync_to_async
from django.db.models import Max
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .artifact_orm import read_native_artifact
from .auth.authorization import Permission
from .control_orm import (
    ArtifactRow,
    JobRow,
    ResourceDependencyRow,
    ResourceVersionRow,
    ValidationReceiptRow,
)
from .native_control import NativeAPIView, native_employee, native_state
from .resource_drf import (
    editable_resource,
    freeze_validation_draft,
    record_resource_form,
    resource_version_representation,
    workspace_resource_draft,
)
from .service import Problem, now
from .services.publish import invalid_publication_provenance, verify_publication_provenance
from .services.resource import SnapshotTarget, asset_references, document_hash
from .settings import Settings
from .workspace_drf import record_workspace_audit


class _Publish(serializers.Serializer[dict[str, Any]]):
    revision = serializers.IntegerField()
    validationReceiptId = serializers.CharField(trim_whitespace=False)


class PublishResource(NativeAPIView):
    """依照当前资源与不可变制品复验发布回执，不符合即回滚。"""

    configuration: Settings | None = None

    def post(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        assert self.configuration is not None
        data = self.body(request, "PublishRequest", _Publish)
        workspace, resource = editable_resource(
            request, workspace_id, resource_id, Permission.PUBLISH
        )
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        if draft.revision != data["revision"]:
            raise Problem(409, "STALE_REVISION", "Draft revision changed; reload the draft")
        state = native_state(request)
        employee = native_employee(request).business_id
        receipts = ValidationReceiptRow.objects.using(state.alias).filter(workspace_id=workspace_id)
        receipt = receipts.filter(
            business_id=data["validationReceiptId"],
            resource_id=resource_id,
            revision=draft.revision,
        ).first()
        if receipt is None:
            raise Problem(409, "INVALID_RECEIPT", "Receipt does not match this draft")
        target = SnapshotTarget(
            workspace_id, resource_id, resource.kind, draft.revision, draft.document_json
        )
        snapshot = freeze_validation_draft(state.alias, self.configuration, employee, target)
        if (
            receipt.source_hash != snapshot["sourceHash"]
            or receipt.engine_version != snapshot["engineVersion"]
        ):
            raise Problem(409, "INVALID_RECEIPT", "Receipt source or engine does not match")
        job = (
            JobRow.objects.using(state.alias)
            .filter(
                workspace_id=workspace_id,
                business_id=receipt.job_id,
            )
            .first()
        )
        if job is None:
            raise invalid_publication_provenance()

        async def artifact(digest: str) -> ArtifactRow:
            return await sync_to_async(read_native_artifact)(state.alias, workspace_id, digest)

        async_to_sync(verify_publication_provenance)(job, receipt, snapshot, artifact)
        versions = ResourceVersionRow.objects.using(state.alias).filter(
            workspace_id=workspace_id,
            resource_id=resource_id,
        )
        existing = versions.filter(draft_revision=draft.revision).first()
        digest = document_hash(draft.document_json)
        if existing is not None:
            original = receipts.filter(business_id=existing.receipt_id).first()
            if (
                original is None
                or original.compiled_bundle_sha256 != receipt.compiled_bundle_sha256
            ):
                raise Problem(
                    409,
                    "REPRODUCIBILITY_CONFLICT",
                    "This immutable revision already binds different compiled artifacts",
                )
            if (
                existing.source_hash != snapshot["sourceHash"]
                or existing.engine_version != snapshot["engineVersion"]
                or existing.sha256 != digest
            ):
                raise Problem(
                    409,
                    "REVISION_ALREADY_PUBLISHED",
                    "This revision was published with a different source or engine; save a new revision",
                )
            return Response(resource_version_representation(existing), status=201)
        number = versions.aggregate(latest=Max("version_no"))["latest"] or 0
        identifier = snapshot["validationTarget"]["versionId"]
        version = versions.create(
            business_id=identifier,
            workspace_id=workspace_id,
            resource_id=resource_id,
            kind=resource.kind,
            version_no=number + 1,
            draft_revision=draft.revision,
            document_json=draft.document_json,
            sha256=digest,
            source_hash=snapshot["sourceHash"],
            engine_version=snapshot["engineVersion"],
            receipt_id=receipt.business_id,
            published_by=employee,
            published_at=now(),
            created_by=state.actor,
            updated_by=state.actor,
        )
        ResourceDependencyRow.objects.using(state.alias).bulk_create(
            [
                ResourceDependencyRow(
                    workspace_id=workspace_id,
                    version_id=identifier,
                    dependency_version_id=dependency,
                    created_by=state.actor,
                    updated_by=state.actor,
                )
                for dependency, _ in asset_references(draft.document_json)
            ]
        )
        resource.latest_version_id = identifier
        resource.has_latest_version_id = True
        resource.status = "PUBLISHED"
        resource.updated_by = state.actor
        resource.save(
            update_fields=["latest_version_id", "has_latest_version_id", "status", "updated_by"]
        )
        action = "resource.published"
        record_workspace_audit(request, workspace, action, identifier)
        record_resource_form(request, draft, action)
        return Response(resource_version_representation(version), status=201)


def resource_publish_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    return {("publish", "POST"): PublishResource.as_view(configuration=settings)}
