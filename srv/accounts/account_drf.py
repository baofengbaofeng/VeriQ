"""账号接口在现行员工和会话表上读取自助资料、分页登录会话，收到撤销与改密请求时同步更新认证状态。"""

from collections.abc import Callable, Mapping
from typing import Any, cast

from asgiref.sync import async_to_sync
from django.db.models import Case, CharField, DateTimeField, F, Func, Q, QuerySet, Value, When
from django.db.models.functions import Cast, Concat, Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.passwords import hash_password, verify
from srv.accounts.auth.session_client import session_client_metadata
from srv.accounts.employee_orm import (
    employee_payload,
    invalidate_employee_sessions,
    record_employee_audit,
)
from srv.accounts.models import (
    EmployeePasswordRow,
    EmployeeRow,
    GrantRow,
    ResetTokenRow,
    SessionRow,
)
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page
from srv.transport.serializers import RepresentationSerializer, RequestSerializer

_BROWSERS = {
    "CHROME": "Chrome",
    "CHROMIUM": "Chromium",
    "EDGE": "Microsoft Edge",
    "FIREFOX": "Firefox",
    "SAFARI": "Safari",
    "OPERA": "Opera",
    "ELECTRON": "Electron",
}
_SYSTEMS = {
    "WINDOWS": "Windows",
    "MACOS": "macOS",
    "LINUX": "Linux",
    "IOS": "iOS",
    "ANDROID": "Android",
    "CHROMEOS": "ChromeOS",
}
_DISPLAY_TIMES = ("%Y/%c/%e %H:%i:%s", "%c/%e/%y, %l:%i:%s %p", "%Y-%m-%d %H:%i:%s")


class _AccountRepresentation(RepresentationSerializer[EmployeeRow]):
    def to_representation(self, instance: EmployeeRow) -> dict[str, Any]:
        return {**employee_payload(instance), "systemAdmin": instance.system_admin}


class _SessionRepresentation(RepresentationSerializer[SessionRow]):
    def to_representation(self, instance: SessionRow) -> dict[str, Any]:
        summary = {
            "id": instance.business_id,
            "createdAt": stamp(instance.created_at),
            "expiresAt": stamp(instance.expires_at),
            "current": instance.business_id == self.context["current_id"],
        }
        for attribute, output in (
            ("browser", "browser"),
            ("operating_system", "operatingSystem"),
            ("browser_version", "browserVersion"),
            ("operating_system_version", "operatingSystemVersion"),
        ):
            if getattr(instance, f"has_{attribute}"):
                summary[output] = getattr(instance, attribute)
        if instance.has_last_active_at:
            summary["lastActiveAt"] = stamp(instance.last_active_at)
        return summary


class _Empty(RequestSerializer[Any]):
    """批量撤销会话使用公开空对象契约，账号和撤销范围均来自当前认证会话及该接口绑定的操作。"""


class _PasswordChange(RequestSerializer[Any]):
    currentPassword = serializers.CharField(max_length=1024, trim_whitespace=False)
    newPassword = serializers.CharField(min_length=12, max_length=1024, trim_whitespace=False)


def _version_updates(session: SessionRow, metadata: Mapping[str, str]) -> dict[str, object]:
    updates: dict[str, object] = {}
    for family in ("browser", "operating_system"):
        version = f"{family}_version"
        reported = metadata.get(version)
        if not (
            reported
            and getattr(session, f"has_{family}")
            and getattr(session, family) == metadata.get(family)
        ):
            continue
        if not getattr(session, f"has_{version}") or reported.startswith(
            getattr(session, version) + "."
        ):
            updates[version] = reported
            updates[f"has_{version}"] = True
    return updates


def _enrich_version_metadata(request: Request, current: SessionRow) -> None:
    state = native_state(request)
    metadata = session_client_metadata(request.headers)
    if not _version_updates(current, metadata):
        return
    # 检测到可补充的设备版本后才锁定会话行，锁内再次比较元数据，保护其他标签页已经保存的详细版本。
    sessions = SessionRow.objects.using(state.alias)
    latest = sessions.select_for_update().filter(pk=current.pk, expires_at__gt=now()).first()
    if latest is None:
        return
    if updates := _version_updates(latest, metadata):
        sessions.filter(pk=latest.pk).update(updated_by=state.actor, **updates)


def _classified_label(field: str, labels: dict[str, str], other: str) -> Case:
    version = f"{field}_version"
    display = Case(
        *(
            When(Q(**{field: code, f"has_{field}": True}), then=Value(label))
            for code, label in {**labels, "OTHER": other}.items()
        ),
        default=Value("—"),
        output_field=CharField(),
    )
    return Case(
        When(
            Q(**{f"has_{version}": True}),
            then=Concat(display, Value(" "), Cast(F(version), CharField())),
        ),
        default=display,
        output_field=CharField(),
    )


def _device_label(other_browser: str, other_system: str) -> Case:
    return Case(
        When(has_browser=False, has_operating_system=False, then=Value("—")),
        default=Concat(
            _classified_label("browser", _BROWSERS, other_browser),
            Value(" / "),
            _classified_label("operating_system", _SYSTEMS, other_system),
        ),
        output_field=CharField(),
    )


def _session_search(query: QuerySet[SessionRow], current: str, text: str) -> QuerySet[SessionRow]:
    """以设备名称、会话状态及北京时间展示格式构造搜索条件，先匹配当前员工整组会话再查询目标页。"""
    activity = Case(
        When(has_last_active_at=True, then=F("last_active_at")),
        output_field=DateTimeField(),
    )
    times = (
        Func(
            Func(
                column,
                Value("+00:00"),
                Value("+08:00"),
                function="CONVERT_TZ",
                output_field=DateTimeField(),
            ),
            Value(pattern),
            function="DATE_FORMAT",
            output_field=CharField(),
        )
        for column in (F("created_at"), F("expires_at"), activity)
        for pattern in _DISPLAY_TIMES
    )
    fields = (
        _device_label("Other browser", "Other operating system"),
        _device_label("其他浏览器", "其他操作系统"),
        Case(When(has_last_active_at=False, then=Value("—")), output_field=CharField()),
        Case(
            When(business_id=current, then=Value("当前会话 This session")),
            default=Value("其他会话 Other session"),
        ),
        *times,
    )
    matches = Q()
    aliases = {}
    for index, expression in enumerate(fields):
        name = f"session_label_{index}"
        aliases[name] = Lower(Cast(expression, CharField()))
        matches |= Q(**{f"{name}__contains": text.lower()})
    return query.alias(**aliases).filter(matches)


def _record_revocation(request: Request, action: str, target: str) -> None:
    state = native_state(request)
    record_employee_audit(
        state.alias,
        action,
        editor=state.actor,
        employee_id=native_employee(request).business_id,
        target_id=target,
    )


class AccountDetail(NativeAPIView):
    """账号详情从已认证员工读取公开资料，保持员工业务编号、邮箱、显示名、启用状态和登记时间。"""

    def get(self, request: Request) -> Response:
        """根据当前请求已验证的员工构造账号资料响应，使用共享投影保持网页和桌面看到相同字段。"""
        return Response(_AccountRepresentation(native_employee(request)).data)


class SessionCollection(NativeAPIView):
    """当前员工会话目录在数据库中按有效期和搜索限定结果，再按创建时间与业务编号稳定计数和取页。"""

    def get(self, request: Request) -> Response:
        """读取当前账号未过期的会话，补充可用的设备版本信息并标记当前会话，返回授权范围内的总数。"""
        state = native_state(request)
        # 关闭会话列表请求的活动时间更新，用户可检查当前与其他设备的时间记录而不把查询当作登录活动。
        state.activity = None
        current = cast(SessionRow, request.auth)
        _enrich_version_metadata(request, current)
        page = Page.read(DjangoQueryArguments(request.query_params))
        query = SessionRow.objects.using(state.alias).filter(
            user_id=current.user_id, expires_at__gt=now()
        )
        if page.q:
            query = _session_search(query, current.business_id, page.q)
        count = query.count()
        offset = (page.page - 1) * page.size
        rows = (
            query.order_by("created_at", "business_id")[offset : offset + page.size]
            if offset < count
            else []
        )
        serializer = _SessionRepresentation(context={"current_id": current.business_id})
        return Response(page.result([serializer.to_representation(row) for row in rows], count))


class RevokeSession(NativeAPIView):
    """单会话撤销限制为当前员工所有的其他有效会话，同时关闭与该会话绑定的 OAuth 授权。"""

    def delete(self, request: Request, session_id: str) -> Response:
        """检查目标会话属于当前员工且未过期，单独撤销保留当前会话，并在本次事务登记目标审计。"""
        state = native_state(request)
        current = cast(SessionRow, request.auth)
        session_id = session_id.lower()
        if session_id == current.business_id:
            raise Problem(
                409, "CANNOT_REVOKE_CURRENT_SESSION", "Cannot revoke the current session separately"
            )
        count, _ = (
            SessionRow.objects.using(state.alias)
            .filter(business_id=session_id, user_id=current.user_id, expires_at__gt=now())
            .delete()
        )
        if count != 1:
            raise Problem(404, "SESSION_NOT_FOUND", "Active session not found")
        GrantRow.objects.using(state.alias).filter(session_id=session_id).update(
            revoked=True, updated_by=state.actor
        )
        _record_revocation(request, "session.revoked", session_id)
        return Response({})


class _SessionInvalidation(NativeAPIView):
    secure_cookie = False

    def signed_out(
        self, request: Request, action: str, password_hash: str | None = None
    ) -> Response:
        """按当前员工撤销全部会话和已见 OAuth 授权，改密时一并删除重置令牌并清除浏览器会话。"""
        state = native_state(request)
        user_id = native_employee(request).business_id
        if password_hash is not None:
            EmployeePasswordRow.objects.using(state.alias).filter(business_id=user_id).update(
                password_hash=password_hash, updated_by=state.actor
            )
            ResetTokenRow.objects.using(state.alias).filter(user_id=user_id).delete()
        invalidate_employee_sessions(state.alias, user_id, state.actor)
        _record_revocation(request, action, user_id)
        state.activity = None
        response = Response({})
        response.set_cookie(
            "veriq_session",
            value="",
            max_age=0,
            expires="Thu, 01 Jan 1970 00:00:00 GMT",
            path="/",
            samesite="Strict",
            secure=self.secure_cookie,
        )
        return response


class RevokeAccountSessions(_SessionInvalidation):
    """为当前员工提供全部会话撤销入口，旧 OAuth 授权由账号撤销时间界限和登记墓碑共同失效。"""

    def post(self, request: Request) -> Response:
        """接受公开空对象，在当前员工范围内撤销会话并记入审计，响应同步清除当前浏览器会话。"""
        self.body(request, "Empty", _Empty)
        return self.signed_out(request, "sessions.revoked")


class AccountPassword(_SessionInvalidation):
    """员工自助改密须持有当前认证并验证旧口令，新散列、会话撤销和密码变更审计同事务写入。"""

    def post(self, request: Request) -> Response:
        """验证当前口令后计算新口令散列，经共用注销路径更新账户、删除重置链接并撤销现行会话。"""
        data = self.body(request, "ChangePasswordRequest", _PasswordChange)
        state = native_state(request)
        employee = native_employee(request)
        credential = EmployeePasswordRow.objects.using(state.alias).get(
            business_id=employee.business_id
        )
        if not async_to_sync(verify)(credential.password_hash, data["currentPassword"]):
            raise Problem(400, "INVALID_PASSWORD", "Current password is incorrect")
        replacement = async_to_sync(hash_password)(data["newPassword"])
        return self.signed_out(request, "password.changed", replacement)


def account_views(*, secure_cookie: bool = False) -> dict[tuple[str, str], Callable[..., Response]]:
    """将账号详情、会话目录、单项撤销、全部撤销及改密装配到已发布方法，注入部署 Cookie 策略。"""
    return {
        ("account", "GET"): AccountDetail.as_view(),
        ("sessions", "GET"): SessionCollection.as_view(),
        ("password", "POST"): AccountPassword.as_view(secure_cookie=secure_cookie),
        ("revoke-session", "DELETE"): RevokeSession.as_view(),
        ("revoke-own", "POST"): RevokeAccountSessions.as_view(secure_cookie=secure_cookie),
    }
