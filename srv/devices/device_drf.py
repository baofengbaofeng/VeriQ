"""The native device entry authenticates the current credential and handles rotation and logout.

The installation write lock coordinates credential generations and authenticated audit attribution.
"""

from collections.abc import Callable
from datetime import timedelta
from secrets import token_urlsafe
from typing import Any
from uuid import uuid4

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.devices.models import RuntimeBindingRow, RuntimeGrantRow, RuntimeTokenRow
from srv.devices.native_access import require_native_device
from srv.devices.runtime_drf import _users, runtime_directory_payload
from srv.devices.services.token_orm import _bearer_value
from srv.operations.domain_audit_orm import record_domain_audit
from srv.transport.native_control import NativeMachineAPIView, native_state
from srv.transport.serializers import RequestSerializer


def _audit_token(request: Request, binding: RuntimeBindingRow, action: str) -> None:
    state = native_state(request)
    runtime = binding.runtime
    record_domain_audit(
        state.alias,
        state.actor,
        action,
        runtime.business_id,
        actor_id=runtime.owner_user_id if runtime.has_owner_user_id else None,
        workspace_id=binding.workspace_id,
    )


def _credential(token: RuntimeTokenRow, secret: str) -> dict[str, str]:
    return {
        "runnerId": token.runtime_id,
        "workspaceId": token.workspace_id,
        "deviceToken": secret,
        "expiresAt": stamp(token.expires_at),
    }


def issue_native_runtime_token(
    request: Request, binding: RuntimeBindingRow, secret: str | None = None
) -> dict[str, str]:
    """Issue a twenty-four-hour credential to the bound device within the authorized installation transaction.

    Persist the digest, and deliver the plaintext in the current response.
    """
    state = native_state(request)
    secret = secret or token_urlsafe(32)
    issued = now()
    token = RuntimeTokenRow.objects.using(state.alias).create(
        business_id=str(uuid4()),
        runtime_id=binding.runtime_id,
        workspace_id=binding.workspace_id,
        token_hash=digest(secret),
        expires_at=issued + timedelta(hours=24),
        created_at=issued,
        created_by=state.actor,
        updated_by=state.actor,
    )
    _audit_token(request, binding, "runtime.token_issued")
    return _credential(token, secret)


def _revoke_token(
    request: Request,
    binding: RuntimeBindingRow,
    token: RuntimeTokenRow,
    *,
    rotation: tuple[str, str] | None = None,
) -> None:
    state = native_state(request)
    token.revoked = True
    token.updated_by = state.actor
    fields = ["revoked", "updated_by"]
    if rotation is not None:
        token.rotation_request_id, token.successor_hash = rotation
        token.has_rotation_request_id = token.has_successor_hash = True
        fields.extend(
            (
                "rotation_request_id",
                "has_rotation_request_id",
                "successor_hash",
                "has_successor_hash",
            )
        )
    token.save(using=state.alias, update_fields=fields)
    _audit_token(request, binding, "runtime.token_revoked")


class _Rotation(RequestSerializer[dict[str, Any]]):
    clientRequestId = serializers.CharField(required=False, trim_whitespace=False)
    replacementToken = serializers.CharField(required=False, trim_whitespace=False)


class _Empty(RequestSerializer[dict[str, Any]]):
    pass


class DeviceInfo(NativeMachineAPIView):
    """The current device credential reads only the public projection of the bound device and workspace.

    The installation lock makes reads and concurrent logout take effect in the same order.
    """

    lock_installation_on_read = True

    def get(self, request: Request) -> Response:
        """After verifying the current-generation credential, return device details and the workspace grant list.

        The device subject's response management permission is fixed off.
        """
        binding, _ = require_native_device(request, request.headers.get("Authorization", ""))
        binding.can_manage = False
        grants = RuntimeGrantRow.objects.using(native_state(request).alias).filter(
            runtime_id=binding.runtime_id, workspace_id=binding.workspace_id
        )
        return Response(runtime_directory_payload(binding, _users(grants), now()))


class DeviceRotate(NativeMachineAPIView):
    """Rotation revokes the old generation and issues a new one within the same installation write lock.

    Recovering a committed result checks the old credential, original request, and replacement credential.
    """

    def post(self, request: Request) -> Response:
        """Validate the rotation body; an empty body generates a new credential, and when a request ID.

        Replacement credential are provided, recover the rotation from their persistent association.
        """
        data = self.body(request, "DeviceRotationRequest", _Rotation)
        authorization = request.headers.get("Authorization", "")
        if not data:
            binding, token = require_native_device(request, authorization)
            _revoke_token(request, binding, token)
            return Response(issue_native_runtime_token(request, binding))

        replacement = data["replacementToken"]
        if authorization == "Bearer " + replacement:
            raise Problem(400, "INVALID_ROTATION", "Replacement must be a new credential")
        old = _bearer_value(authorization)
        tokens = RuntimeTokenRow.objects.using(native_state(request).alias)
        predecessor = tokens.select_for_update().filter(token_hash=digest(old)).first()
        request_id = data["clientRequestId"]
        hashed = digest(replacement)
        refused = Problem(401, "DEVICE_UNAUTHORIZED", "Rotation recovery is not authorized")
        if predecessor is not None and predecessor.has_rotation_request_id:
            if (
                predecessor.rotation_request_id != request_id
                or predecessor.successor_hash != hashed
            ):
                raise refused
            _, successor = require_native_device(request, "Bearer " + replacement)
            if (successor.runtime_id, successor.workspace_id) != (
                predecessor.runtime_id,
                predecessor.workspace_id,
            ):
                raise refused
            return Response(_credential(successor, replacement))

        binding, token = require_native_device(request, authorization)
        if tokens.filter(token_hash=hashed).exists():
            raise Problem(400, "INVALID_ROTATION", "Replacement must be a new credential")
        _revoke_token(request, binding, token, rotation=(request_id, hashed))
        return Response(issue_native_runtime_token(request, binding, replacement))


class DeviceLogout(NativeMachineAPIView):
    """Native logout revokes this request's device credential, preserves the device's workspace binding.

    Attributes the revocation audit to the authenticated device.
    """

    def post(self, request: Request) -> Response:
        """Validate the empty request object and current device credential, write credential revocation.

        Attribution audit in the same transaction, and return an empty object on success.
        """
        self.body(request, "EmptyObject", _Empty)
        binding, token = require_native_device(request, request.headers.get("Authorization", ""))
        _revoke_token(request, binding, token)
        return Response({})


def device_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the device's own query, rotation, and logout as production Django method callbacks.

    Each reusing the machine-subject authentication boundary.
    """
    return {
        ("device-info", "GET"): DeviceInfo.as_view(),
        ("device-rotate", "POST"): DeviceRotate.as_view(),
        ("device-logout", "POST"): DeviceLogout.as_view(),
    }
