"""原生设备入口认证当前凭据并处理轮换与注销，安装写锁协调凭据代际和经过认证的审计归属。"""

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
    """在已授权的安装事务内为绑定设备签发二十四小时凭据，持久化摘要并在当前响应交付明文。"""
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
    """当前设备凭据只读取绑定设备和工作区的公开投影，安装锁使读取和并发注销按同一顺序生效。"""

    lock_installation_on_read = True

    def get(self, request: Request) -> Response:
        """核对当前代凭据后返回设备资料和工作区内授权名单，设备主体的响应管理权限固定为关闭。"""
        binding, _ = require_native_device(request, request.headers.get("Authorization", ""))
        binding.can_manage = False
        grants = RuntimeGrantRow.objects.using(native_state(request).alias).filter(
            runtime_id=binding.runtime_id, workspace_id=binding.workspace_id
        )
        return Response(runtime_directory_payload(binding, _users(grants), now()))


class DeviceRotate(NativeMachineAPIView):
    """轮换在同一安装写锁内撤销旧代并签发新代，恢复已提交结果时核对旧凭据、原请求和替代凭据。"""

    def post(self, request: Request) -> Response:
        """校验轮换正文，空正文生成新凭据，传入请求编号与替代凭据时按两者的持久关联恢复轮换。"""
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
    """原生注销撤销本次请求的设备凭据，保留设备所在工作区绑定并将撤销审计归属到已认证设备。"""

    def post(self, request: Request) -> Response:
        """验证空请求对象和当前设备凭据，在同一事务写入凭据撤销与归属审计，成功返回空对象。"""
        self.body(request, "EmptyObject", _Empty)
        binding, token = require_native_device(request, request.headers.get("Authorization", ""))
        _revoke_token(request, binding, token)
        return Response({})


def device_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """将设备自身查询、轮换与注销注册为生产 Django 的方法回调，各回调沿用机器主体认证边界。"""
    return {
        ("device-info", "GET"): DeviceInfo.as_view(),
        ("device-rotate", "POST"): DeviceRotate.as_view(),
        ("device-logout", "POST"): DeviceLogout.as_view(),
    }
