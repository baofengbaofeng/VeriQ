"""原生设备凭证的认证、轮换及注销在已锁定的安装事务内修改同一代凭证。"""

from collections.abc import Callable
from datetime import timedelta
from secrets import token_urlsafe
from typing import Any
from uuid import uuid4

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .control_orm import AuditRow, RuntimeBindingRow, RuntimeGrantRow, RuntimeTokenRow, WorkspaceRow
from .native_control import NativeMachineAPIView, bind_native_machine, native_state
from .runtime_drf import runtime_directory_payload, _users, require_current_runtime_owner
from .service import Problem, digest, now, stamp


def _bearer_value(authorization: str) -> str:
    if not authorization.startswith("Bearer ") or not 43 <= len(authorization[7:]) <= 128:
        raise Problem(401, "DEVICE_UNAUTHORIZED", "Valid device authentication required")
    return authorization[7:]


def require_native_device(
    request: Request, authorization: str
) -> tuple[RuntimeBindingRow, RuntimeTokenRow]:
    """验证当前代的哈希、设备绑定和所属员工或服务账号的实时权限。"""
    secret = _bearer_value(authorization)
    state = native_state(request)
    token = (
        RuntimeTokenRow.objects.using(state.alias)
        .select_for_update()
        .filter(token_hash=digest(secret), revoked=False, expires_at__gt=now())
        .first()
    )
    if token is None:
        raise Problem(401, "DEVICE_UNAUTHORIZED", "Device credential is expired or revoked")
    binding = (
        RuntimeBindingRow.objects.using(state.alias)
        .select_related("runtime")
        .filter(runtime_id=token.runtime_id, workspace_id=token.workspace_id)
        .first()
    )
    if binding is None:
        raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
    workspace = (
        WorkspaceRow.objects.using(state.alias).filter(business_id=token.workspace_id).first()
    )
    if workspace is None:
        raise Problem(401, "DEVICE_REVOKED", "Runtime owner or Workspace is inactive")
    require_current_runtime_owner(request, workspace, binding)
    bind_native_machine(state, "RUNTIME", binding.runtime_id, workspace_id=binding.workspace_id)
    return binding, token


def _audit_token(request: Request, binding: RuntimeBindingRow, action: str) -> None:
    state = native_state(request)
    runtime = binding.runtime
    AuditRow.objects.using(state.alias).create(
        business_id=str(uuid4()),
        actor_id=runtime.owner_user_id,
        has_actor_id=runtime.has_owner_user_id,
        workspace_id=binding.workspace_id,
        has_workspace_id=True,
        target_id=runtime.business_id,
        has_target_id=True,
        action=action,
        created_at=now(),
        created_by=state.actor,
        updated_by=state.actor,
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
    """在已授权的事务内签发设备凭证，唯一一次通过响应交付明文。"""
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


class _Rotation(serializers.Serializer[dict[str, Any]]):
    clientRequestId = serializers.CharField(required=False, trim_whitespace=False)
    replacementToken = serializers.CharField(required=False, trim_whitespace=False)


class _Empty(serializers.Serializer[dict[str, Any]]):
    pass


class DeviceInfo(NativeMachineAPIView):
    """使用当前设备凭证查询设备自身与所在工作区，写锁确保与注销的顺序一致。"""

    lock_installation_on_read = True

    def get(self, request: Request) -> Response:
        binding, _ = require_native_device(request, request.headers.get("Authorization", ""))
        binding.can_manage = False
        grants = RuntimeGrantRow.objects.using(native_state(request).alias).filter(
            runtime_id=binding.runtime_id, workspace_id=binding.workspace_id
        )
        return Response(runtime_directory_payload(binding, _users(grants), now()))


class DeviceRotate(NativeMachineAPIView):
    """轮换成功只保留新代权限，原凭证仅能重取已确认的同一轮换结果。"""

    def post(self, request: Request) -> Response:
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
    """只撤销当前请求持有的设备凭证。"""

    def post(self, request: Request) -> Response:
        self.body(request, "EmptyObject", _Empty)
        binding, token = require_native_device(request, request.headers.get("Authorization", ""))
        _revoke_token(request, binding, token)
        return Response({})


def device_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {
        ("device-info", "GET"): DeviceInfo.as_view(),
        ("device-rotate", "POST"): DeviceRotate.as_view(),
        ("device-logout", "POST"): DeviceLogout.as_view(),
    }
