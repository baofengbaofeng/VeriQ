"""私有临时表在当前工作区授权和单一修订锁下查询、替换及回收。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.resources.datasets.services.dataset_preview import preflight_dataset
from srv.table_queries import native_queries
from srv.table_queries.services.table_query import TABLE_QUERY_BODY_LIMIT
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView
from srv.transport.pagination import Page, argument
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace


class _Preview(RequestSerializer[Any]):
    dataset = serializers.DictField()
    columns = serializers.ListField()


class _Create(RequestSerializer[Any]):
    kind = serializers.CharField()
    rows = serializers.ListField(required=False)
    draft = serializers.DictField(required=False)


class _Replace(RequestSerializer[Any]):
    revision = serializers.IntegerField()
    rows = serializers.ListField()


class _TableQueryAPIView(NativeAPIView):
    body_limit = TABLE_QUERY_BODY_LIMIT
    lock_installation_on_write = False
    # 修订锁等待者获得锁后必须读取最新提交的行和配额，防止在较旧快照上验证并发替换后的状态。
    read_committed = True


class TableImportPreview(_TableQueryAPIView):
    """为已有工作区访问权限的员工校验导入预览，预检只返回诊断，浏览器确认前不会创建临时表或保存草稿。"""

    def post(self, request: Request, workspace_id: str) -> Response:
        """按公开导入请求契约解码候选数据与列映射，验证工作区读取权限后才将完整候选交给数据集领域规则。"""
        body = self.body(request, "TableImportPreviewRequest", _Preview)
        authorize_workspace(request, workspace_id, Permission.VIEW)
        return Response(preflight_dataset(body["dataset"], body["columns"]))


class TableQueryCollection(_TableQueryAPIView):
    """接收行或草稿版本以创建临时查询，客户端断开时取消尚未提交的写入，避免留下未完成的查询和审计结果。"""

    cancel_uncommitted_on_disconnect = True

    def post(self, request: Request, workspace_id: str) -> Response:
        """验证创建请求的公开数据形状，由临时表领域执行配额、快照和写入，再将提交后的查询标识作为创建回执。"""
        body = self.body(request, "TableQueryCreate", _Create)
        return Response(native_queries.create_table_query(request, workspace_id, body), status=201)


class TableQueryDetail(_TableQueryAPIView):
    """把 HTTP 页码、筛选和修订转换为临时查询操作，锁定、配额与数据更新统一由所属领域管理以维持事务顺序。"""

    def get(self, request: Request, workspace_id: str, query_id: str) -> Response:
        """验证修订号和选择器参数的 HTTP 边界后读取指定页，服务在修订锁内核对归属并返回该条件下的匹配总数。"""
        args = DjangoQueryArguments(request.query_params)
        revision = argument(args, "revision")
        if (
            revision is None
            or not revision.isascii()
            or not revision.isdecimal()
            or len(revision) > 16
            or int(revision) < 1
        ):
            raise Problem(400, "INVALID_FILTER", "A positive table revision is required")
        index = argument(args, "stepIndex")
        if index is not None and (
            not index.isascii() or not index.isdecimal() or len(index) > 6 or int(index) > 500000
        ):
            raise Problem(400, "INVALID_FILTER", "Invalid step index")
        exact = argument(args, "exactChoice")
        if exact is not None and not 1 <= len(exact) <= 65535:
            raise Problem(400, "INVALID_FILTER", "Invalid exact choice")
        page = Page.read(args)
        filters = native_queries.TableQueryFilters(
            choice_field=argument(args, "choiceField"),
            step_index=int(index) if index is not None else None,
            exact_choice=exact,
            row_type=argument(args, "rowType"),
        )
        return Response(
            native_queries.read_table_query(
                request, workspace_id, query_id, int(revision), page, filters
            )
        )

    def put(self, request: Request, workspace_id: str, query_id: str) -> Response:
        """验证替换请求并委托领域核对最新修订和配额，成功响应携带已更新的修订号，供调用方继续指定快照读取。"""
        body = self.body(request, "TableQueryReplace", _Replace)
        return Response(native_queries.replace_table_query(request, workspace_id, query_id, body))

    def delete(self, request: Request, workspace_id: str, query_id: str) -> Response:
        """请求按当前员工和工作区删除临时表，事务提交后返回无正文的成功状态，避免泄露被删行或其他查询的内容。"""
        native_queries.delete_table_query(request, workspace_id, query_id)
        return Response(status=204)


def table_query_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """登记导入预览、查询创建和明细操作，由统一路由映射保留每个公开路径允许的 HTTP 方法与响应形状。"""
    detail = TableQueryDetail.as_view()
    return {
        ("table-import-preview", "POST"): TableImportPreview.as_view(),
        ("table-queries", "POST"): TableQueryCollection.as_view(),
        ("table-query", "GET"): detail,
        ("table-query", "PUT"): detail,
        ("table-query", "DELETE"): detail,
    }
