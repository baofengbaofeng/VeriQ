"""工作区作业与校验回执在当前查看授权下读取现行物理表，发布阶段另行核对草稿修订和制品内容。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.transport.native_control import NativeAPIView, native_state
from srv.resources.services.publish import receipt_dto
from srv.resources.services.validation_queries_orm import (
    get_validation_receipt,
    get_workspace_job,
    job_details,
)
from srv.workspaces.native_access import authorize_workspace


class ResourceJobDetail(NativeAPIView):
    """在已授权工作区查询指定作业和当前关联尝试，从真实作业事实返回可公开诊断与等待原因。"""

    def get(self, request: Request, workspace_id: str, job_id: str) -> Response:
        """按工作区与作业编号读取现行记录，返回状态及已保存的安全诊断，执行来源仍由所属作业确定。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        return Response(job_details(alias, get_workspace_job(alias, workspace_id, job_id)))


class ResourceValidationReceipt(NativeAPIView):
    """读取已写入的历史校验回执及编译来源，保存新草稿不改变该作业原有的回执身份及摘要。"""

    def get(self, request: Request, workspace_id: str, job_id: str) -> Response:
        """核对作业范围与回执记录的工作区，读取持久化的资源、修订、引擎及冻结源摘要供后续复核。"""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        job = get_workspace_job(alias, workspace_id, job_id)
        return Response(receipt_dto(get_validation_receipt(alias, job)))


def resource_job_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """将作业详情和校验回执读取注册为不同公开方法，使工作区授权和历史回执边界在生产入口生效。"""
    return {
        ("job", "GET"): ResourceJobDetail.as_view(),
        ("validation-receipt", "GET"): ResourceValidationReceipt.as_view(),
    }
