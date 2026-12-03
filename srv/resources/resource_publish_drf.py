"""发布对当前草稿、编译回执与制品字节一并复核，版本、依赖边、最新指针和审计同事务提交。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.config.settings import Settings
from srv.resources.native_drafts import (
    editable_resource,
    record_resource_form,
    workspace_resource_draft,
)
from srv.resources.services.resource_queries import resource_version_representation
from srv.resources.services.publication_orm import (
    publish_verified_resource,
    verify_resource_publication,
)
from srv.transport.native_control import NativeAPIView, native_employee, native_state
from srv.transport.serializers import RequestSerializer


class _Publish(RequestSerializer[dict[str, Any]]):
    revision = serializers.IntegerField()
    validationReceiptId = serializers.CharField(trim_whitespace=False)


class PublishResource(NativeAPIView):
    """按当前工作区发布权限复验资源、草稿和不可变制品，通过后登记固定版本及工作区业务审计。"""

    configuration: Settings | None = None

    def post(self, request: Request, workspace_id: str, resource_id: str) -> Response:
        """比对草稿修订、回执来源和编译制品内容，在同一事务建立发布版本、依赖关系和资源版本指针。"""
        assert self.configuration is not None
        data = self.body(request, "PublishRequest", _Publish)
        _, resource = editable_resource(request, workspace_id, resource_id, Permission.PUBLISH)
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        alias = native_state(request).alias
        employee = native_employee(request).business_id
        receipt, snapshot = verify_resource_publication(
            alias,
            self.configuration,
            employee,
            resource,
            draft,
            data["revision"],
            data["validationReceiptId"],
        )
        version, created = publish_verified_resource(
            alias, employee, resource, draft, receipt, snapshot
        )
        if created:
            record_resource_form(request, draft, "resource.published")
        return Response(resource_version_representation(version), status=201)


def resource_publish_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """将发布请求注册为原生工作区资源方法，注入部署引擎设定以复用校验时对应的快照与回执规则。"""
    return {("publish", "POST"): PublishResource.as_view(configuration=settings)}
