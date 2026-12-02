"""工作区作业与校验回执沿同一授权快照读取现行 MySQL 表。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import AttemptRow, JobRow, ValidationReceiptRow
from .native_control import NativeAPIView, native_state
from .service import Problem
from .services.compilation_provenance import validation_origin_matches
from .services.publish import receipt_dto
from .services.resource import job_detail_dto
from .workspace_drf import authorize_workspace


def _job(request: Request, workspace_id: str, job_id: str) -> JobRow:
    authorize_workspace(request, workspace_id, Permission.VIEW)
    row = (
        JobRow.objects.using(native_state(request).alias)
        .filter(workspace_id=workspace_id, business_id=job_id)
        .first()
    )
    if row is None:
        raise Problem(404, "JOB_NOT_FOUND", "Job not found")
    return row


class ResourceJobDetail(NativeAPIView):
    """有权员工只读指定工作区作业及其所属尝试的公开诊断。"""

    def get(self, request: Request, workspace_id: str, job_id: str) -> Response:
        job = _job(request, workspace_id, job_id)
        facts = None
        if job.active_attempt_id:
            facts = (
                AttemptRow.objects.using(native_state(request).alias)
                .filter(
                    workspace_id=job.workspace_id,
                    job_id=job.business_id,
                    business_id=job.active_attempt_id,
                )
                .values_list("facts", flat=True)
                .first()
            )
        return Response(job_detail_dto(job, facts))


class ResourceValidationReceipt(NativeAPIView):
    """查询保存的编译回执，草稿的当前修订和产物完整性继续由发布入口核对。"""

    def get(self, request: Request, workspace_id: str, job_id: str) -> Response:
        job = _job(request, workspace_id, job_id)
        receipt = (
            ValidationReceiptRow.objects.using(native_state(request).alias)
            .filter(workspace_id=job.workspace_id, job_id=job.business_id)
            .first()
        )
        if receipt is None or not validation_origin_matches(job, receipt):
            raise Problem(
                409,
                "VALIDATION_RECEIPT_UNAVAILABLE",
                "No successful validation receipt is available",
            )
        return Response(receipt_dto(receipt))


def resource_job_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {
        ("job", "GET"): ResourceJobDetail.as_view(),
        ("validation-receipt", "GET"): ResourceValidationReceipt.as_view(),
    }
