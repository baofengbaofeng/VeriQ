"""Runtime 的完成与事件协议直接执行共享结算域事务。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response
from sqlalchemy.ext.asyncio import AsyncSession

from .credentials.resolve import CredentialProofTransport
from .db import Database
from .native_control import NativeMachineAPIView, native_domain_response
from .services.completion import CompletionService
from .services.content import CHUNK_BYTES
from .settings import Settings


class _AttemptProof(serializers.Serializer[dict[str, Any]]):
    leaseToken = serializers.CharField(trim_whitespace=False)
    fencingToken = serializers.IntegerField()


class _Finish(_AttemptProof):
    kind = serializers.CharField(trim_whitespace=False)
    outcome = serializers.CharField(trim_whitespace=False)
    manifestSha256 = serializers.CharField(trim_whitespace=False)
    lastSequence = serializers.IntegerField()
    cleanupStatus = serializers.CharField(trim_whitespace=False)


class _Events(_AttemptProof):
    events = serializers.ListField(child=serializers.DictField())


class AttemptCompletion(NativeMachineAPIView):
    """保留结算、证据检查及 Run 聚合在同一个领域事务。"""

    database_required = False
    body_limit = CHUNK_BYTES
    configuration: Settings | None = None
    database: Database | None = None
    accept_events = False

    def post(self, request: Request, attempt_id: str) -> Response:
        settings, db = self.configuration, self.database
        assert settings is not None and db is not None
        if self.accept_events:
            data = self.body(request, "EventBatchRequest", _Events)
        else:
            data = self.body(request, "FinishRequest", _Finish)
        proof = CredentialProofTransport.parse(
            request.headers.get("Authorization", ""), data["leaseToken"], str(data["fencingToken"])
        )

        async def complete(session: AsyncSession) -> dict[str, Any]:
            service = CompletionService(session, settings)
            if self.accept_events:
                return await service.events(attempt_id, proof, data["events"])
            return await service.finish(attempt_id, proof, data)

        return native_domain_response(request, db, complete)


def runtime_completion_views(
    settings: Settings, db: Database
) -> dict[tuple[str, str], Callable[..., Response]]:
    return {
        ("finish", "POST"): AttemptCompletion.as_view(configuration=settings, database=db),
        ("events", "POST"): AttemptCompletion.as_view(
            configuration=settings, database=db, accept_events=True
        ),
    }
