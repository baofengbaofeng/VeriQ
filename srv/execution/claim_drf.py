"""设备领取先经原生 DRF 校验请求，随后在共享执行事务内复核当前设备、候选作业和可用容量。"""

from collections.abc import Awaitable, Callable
from typing import Any

from django.http import JsonResponse
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.core.logging_context import current_trace
from srv.devices.native_access import require_native_device
from srv.execution.services.jobs import ClosedClaim, DeviceClaim
from srv.persistence.db import Database
from srv.resources.services.content import CHUNK_BYTES
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow


class _ClaimInput(RequestSerializer[Any]):
    runnerId = serializers.CharField(trim_whitespace=False)
    clientRequestId = serializers.CharField(trim_whitespace=False)
    availableSlots = serializers.IntegerField()
    capabilities = serializers.DictField()


class JobClaim(NativeMachineAPIView):
    """持设备凭据与原请求编号领取作业，由领域事务处理并发重放、旧领取关闭、围栏及容量占用。"""

    body_limit = CHUNK_BYTES
    audit_aborted_request = True
    configuration: Settings | None = None
    database: Database | None = None

    def post(self, request: Request) -> Response:
        """校验领取正文与设备凭据输入，执行共享领域事务，关闭旧未激活领取时返回可重试的原请求编号。"""
        body = self.body(request, "ClaimRequest", _ClaimInput)
        configuration, database = self.configuration, self.database
        assert configuration is not None and database is not None
        state = native_state(request)
        binding, _ = require_native_device(request, request.headers.get("Authorization", ""))
        workspace = WorkspaceRow.objects.using(state.alias).get(business_id=binding.workspace_id)

        def after_commit(callback: Callable[[], Awaitable[None]]) -> None:
            state.after_commit = callback

        result = DeviceClaim(
            state.alias, state.actor, configuration, database, workspace, binding, after_commit
        ).claim(body)
        if result is None:
            return Response(status=204)
        if not isinstance(result, ClosedClaim):
            return Response(result)
        trace = current_trace()
        assert trace is not None and trace.request_id is not None
        request_id = trace.request_id

        async def respond_closed() -> JsonResponse:
            return JsonResponse(
                {
                    "code": "UNACTIVATED_CLAIM_CLOSED",
                    "message": "Expired unactivated claim is closed",
                    "details": {"clientRequestId": result.client_request_id},
                    "requestId": request_id,
                },
                status=409,
            )

        state.after_commit = respond_closed
        return Response(status=409)


def claim_views(
    settings: Settings, database: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    """将设备领取注册到生产 Runtime 路径，注入部署配置与共享数据库供作业领域核验和提交。"""
    return {("claim", "POST"): JobClaim.as_view(configuration=settings, database=database)}
