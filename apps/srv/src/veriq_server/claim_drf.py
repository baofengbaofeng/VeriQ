"""设备领取经 DRF 验证传输，作业与容量变更在共享执行事务中提交。"""

from collections.abc import Callable
from typing import Any

from django.http import HttpResponseBase, JsonResponse
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response
from sqlalchemy.ext.asyncio import AsyncSession

from .db import Database
from .logging_context import current_trace
from .native_control import NativeMachineAPIView, native_domain_response
from .services.content import CHUNK_BYTES
from .services.jobs import ClosedClaim, JobService, RuntimeIdentity
from .settings import Settings


class _ClaimInput(serializers.Serializer[Any]):
    runnerId = serializers.CharField(trim_whitespace=False)
    clientRequestId = serializers.CharField(trim_whitespace=False)
    availableSlots = serializers.IntegerField()
    capabilities = serializers.DictField()


class JobClaim(NativeMachineAPIView):
    database_required = False
    body_limit = CHUNK_BYTES
    configuration: Settings | None = None
    database: Database | None = None

    def post(self, request: Request) -> Response:
        body = self.body(request, "ClaimRequest", _ClaimInput)
        identity = RuntimeIdentity(request.headers.get("Authorization", ""))
        configuration, database = self.configuration, self.database
        assert configuration is not None and database is not None

        async def claim(session: AsyncSession) -> dict[str, Any] | HttpResponseBase | None:
            result = await JobService(session, configuration).claim(identity, body)
            if not isinstance(result, ClosedClaim):
                return result
            trace = current_trace()
            assert trace is not None and trace.request_id is not None
            return JsonResponse(
                {
                    "code": "UNACTIVATED_CLAIM_CLOSED",
                    "message": "Expired unactivated claim is closed",
                    "details": {"clientRequestId": result.client_request_id},
                    "requestId": trace.request_id,
                },
                status=409,
            )

        return native_domain_response(request, database, claim)


def claim_views(
    settings: Settings, database: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    return {("claim", "POST"): JobClaim.as_view(configuration=settings, database=database)}
