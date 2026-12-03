"""Runtime 完成上报与事件批次共享租约证明和领域事务，按作业类型校验证据并保留运行汇总。"""

from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.settings import Settings
from srv.devices.native_access import require_native_device
from srv.execution.attempt_proof import CredentialProofTransport
from srv.execution.services.attempt_access_orm import assigned_attempt, require_attempt_proof
from srv.execution.services.completion_orm import AttemptCompletionService
from srv.resources.services.content import CHUNK_BYTES
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer


class _AttemptProof(RequestSerializer[dict[str, Any]]):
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
    """按事件或完成请求选择领域结算路径，设备身份、原围栏、证据检查与变更仍在共享事务内处理。"""

    body_limit = CHUNK_BYTES
    audit_aborted_request = True
    configuration: Settings | None = None
    accept_events = False

    def post(self, request: Request, attempt_id: str) -> Response:
        """依据公开正文契约解析完成报告或事件批次，组装租约证明后交给领域服务处理持久化与收尾。"""
        settings = self.configuration
        assert settings is not None
        if self.accept_events:
            data = self.body(request, "EventBatchRequest", _Events)
        else:
            data = self.body(request, "FinishRequest", _Finish)
        proof = CredentialProofTransport.parse(
            request.headers.get("Authorization", ""), data["leaseToken"], str(data["fencingToken"])
        )

        binding, _ = require_native_device(request, proof.authorization)
        state = native_state(request)
        authority = assigned_attempt(state.alias, binding, attempt_id)
        service = AttemptCompletionService(state.alias, state.actor, settings, authority)
        if self.accept_events:
            require_attempt_proof(state.alias, authority, proof)
            return Response(service.events(data["events"]))
        return Response(service.finish(proof, data))


def runtime_completion_views(
    settings: Settings,
) -> dict[tuple[str, str], Callable[..., Response]]:
    """将尝试完成和事件批次注册为各自的生产方法，配置两者复用相同的请求校验和结算服务。"""
    return {
        ("finish", "POST"): AttemptCompletion.as_view(configuration=settings),
        ("events", "POST"): AttemptCompletion.as_view(configuration=settings, accept_events=True),
    }
