"""Runtime completion reports and event batches share lease proof and domain transactions.

Evidence is checked by job type and run summaries are retained.
"""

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
    """Choose the domain settlement path by event or completion request.

        Device identity, original fence, evidence checks, and changes are still handled in the shared
        transaction.
    """

    body_limit = CHUNK_BYTES
    audit_aborted_request = True
    configuration: Settings | None = None
    accept_events = False

    def post(self, request: Request, attempt_id: str) -> Response:
        """Parse the completion report or event batch per the public body contract.

        Assemble lease proof and hand it to the domain service for persistence and finalization.
        """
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
    """Register attempt completion and event batches as separate production methods.

    Both reuse the same request validation and settlement service.
    """
    return {
        ("finish", "POST"): AttemptCompletion.as_view(configuration=settings),
        ("events", "POST"): AttemptCompletion.as_view(configuration=settings, accept_events=True),
    }
