"""仅在已授权工作区分页查询版本摘要，选定版本才读取完整正文。"""

from collections.abc import Callable

from django.db.models import CharField, Q, QuerySet
from django.db.models.functions import Cast, Lower
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import ResourceVersionRow
from .native_control import DjangoQueryArguments, NativeAPIView, native_state
from .pagination import Page, boolean_filter, enums, identifier_filter
from .service import Problem
from .services.resource_queries import VERSION_OPTION_KINDS, version_option_header
from .workspace_drf import authorize_workspace


def _versions(request: Request, workspace_id: str) -> QuerySet[ResourceVersionRow]:
    scope = workspace_id.lower()
    authorize_workspace(request, scope, Permission.VIEW)
    return ResourceVersionRow.objects.using(native_state(request).alias).filter(
        workspace_id=scope, resource__workspace_id=scope
    )


class _VersionOptions(NativeAPIView):
    def get(self, request: Request, workspace_id: str) -> Response:
        versions = _versions(request, workspace_id)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        kinds = enums(args, "kind", VERSION_OPTION_KINDS)
        resource_id = identifier_filter(args, "resourceId")
        if resource_id:
            versions = versions.filter(resource_id=resource_id.lower())
        if kinds:
            versions = versions.filter(kind__in=kinds)
        if boolean_filter(args, "excludeArchived") is True:
            versions = versions.exclude(resource__status="ARCHIVED")
        if page.q:
            term = page.q.lower()
            fields = ("business_id", "kind", "version_no", "resource__name", "resource__key")
            aliases = {}
            matches = Q()
            for index, field in enumerate(fields):
                label = f"search_value_{index}"
                aliases[label] = Lower(Cast(field, CharField()))
                matches |= Q(**{f"{label}__contains": term})
            versions = versions.alias(**aliases).filter(matches)
        total = versions.count()
        start = (page.page - 1) * page.size
        headers = versions.order_by("resource__key", "version_no", "business_id").values_list(
            "business_id",
            "resource_id",
            "kind",
            "version_no",
            "resource__name",
            "resource__key",
            "sha256",
        )
        items = []
        if start < total:
            for identifier, owner, kind, number, name, key, sha in headers[
                start : start + page.size
            ]:
                item = version_option_header(identifier, owner, kind, number, name, key)
                if resource_id:
                    item["sha256"] = sha
                items.append(item)
        return Response(page.result(items, total))


class _VersionOptionDetail(NativeAPIView):
    def get(self, request: Request, workspace_id: str, version_id: str) -> Response:
        version = (
            _versions(request, workspace_id)
            .select_related("resource")
            .filter(business_id=version_id.lower())
            .first()
        )
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        return Response(
            {
                **version_option_header(
                    version.business_id,
                    version.resource_id,
                    version.kind,
                    version.version_no,
                    version.resource.name,
                    version.resource.key,
                ),
                "content": version.document_json,
            }
        )


def version_option_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {
        ("version-options", "GET"): _VersionOptions.as_view(),
        ("version-option", "GET"): _VersionOptionDetail.as_view(),
    }
