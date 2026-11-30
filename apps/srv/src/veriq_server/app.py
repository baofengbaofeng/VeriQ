"""Tornado 唯一应用工厂统一装配健康、构建信息、现有 API 与包内前端资源，并保留密码重置调度、身份注册表、
导出并发槽和尝试证明校验器等既有运行依赖。

production 先验证静态包库存与身份，缺失时不能绑定可服务的应用。development 不读取 dist，前端仍由独立 Vite 代理访问后端。
未知 API 和内部路径先返回结构化错误，不能落入前端入口。公开文件与精确登记
SPA 路由之后才使用最终 JSON 404。控制面运行时仍不需要 Node 或 Chrome，执行能力继续由独立 Runtime 承担。
"""

import asyncio
import re
from typing import TYPE_CHECKING, Any
from tornado.http1connection import HTTP1Connection
from tornado.httputil import HTTPServerRequest
from tornado.web import Application, RequestHandler
from .db import Database
from .log import request_log
from .delivery import Delivery, ResetDispatcher, SMTPDelivery
from .mcp_api.configuration import configured_approval_bindings
from .settings import Settings
from .readiness import ReadinessMonitor
from .auth.oauth import OAuthVerifier
from .handlers.base import API
from .handlers.table_query import TABLE_QUERY_BODY_LIMIT, TableQueryAPI
from .handlers.version_options import ResourceVersionOptionsAPI
from .handlers.static import (
    BuildInfoAPI,
    PublishedFileHandler,
    SPA_RESOURCE_DETAIL_PATTERN,
    SPA_PATHS,
    load_published_site,
)
from .handlers.auth import AuthAPI
from .handlers.account import AccountAPI
from .handlers.admin import AdminAPI
from .handlers.health import HealthAPI
from .handlers.operations import OperationsAPI
from .handlers.examples import SampleWorkspaceExampleAPI
from .handlers.workspace import WorkspaceAPI
from .handlers.resource import DATASET_WRITE_ACTIONS, DATASET_WRITE_BODY_LIMIT, ResourceAPI
from .handlers.credential import CredentialAPI, CredentialResolveAPI, AuthAdapterAPI
from .handlers.service_account import ServiceAccountAPI
from .handlers.execution import ExecutionAPI
from .handlers.dataset_runtime import HttpDatasetAPI, StaticDatasetAPI
from .handlers.run import RunAPI, AttemptAuditAPI
from .handlers.mcp_review import McpReviewAPI
from .handlers.trigger import ExecutionPlanAPI, TriggerAPI, CIReportAPI
from .handlers.report import ReportAPI
from .handlers.notification import NotificationAPI, NotificationWatcher
from .handlers.ai import AiAPI
from .handlers.agent import AgentAPI
from .handlers.bundle import BundleAPI, NativeBundleAPI
from .handlers.import_result import (
    ImportAPI,
    ImportUploadAPI,
    NativeImportAPI,
    NativeImportUploadAPI,
)
from .services.table_query import TableQuerySweeper
from .services.lease import DatabaseAttemptProofVerifier
from .handlers.enrollment import DeviceAPI, EnrollmentAPI, RuntimeAPI
from .service import Problem
from .credentials.registry import IdentityRegistry

if TYPE_CHECKING:
    from tornado.web import _HandlerDelegate


class _ControlApplication(Application):
    """匹配资源写入路由后才增大本次 HTTP 连接的读取额度，通用服务器的其他入站请求仍沿用既有传输约束。"""

    def get_handler_delegate(
        self,
        request: HTTPServerRequest,
        target_class: type[RequestHandler],
        target_kwargs: dict[str, Any] | None = None,
        path_args: list[bytes] | None = None,
        path_kwargs: dict[str, bytes] | None = None,
    ) -> "_HandlerDelegate":
        """Tornado 在读取正文前调用路由委派扩展点，只为确切匹配的创建和草稿写入方法预留大包络。"""
        if (
            target_class is ResourceAPI
            and target_kwargs is not None
            and (target_kwargs.get("action"), request.method) in DATASET_WRITE_ACTIONS
            and isinstance(request.connection, HTTP1Connection)
        ):
            request.connection.set_max_body_size(DATASET_WRITE_BODY_LIMIT)
        if (
            target_class is TableQueryAPI
            and request.method in {"POST", "PUT"}
            and isinstance(request.connection, HTTP1Connection)
        ):
            request.connection.set_max_body_size(TABLE_QUERY_BODY_LIMIT)
        return super().get_handler_delegate(
            request, target_class, target_kwargs, path_args, path_kwargs
        )


class UnknownAPI(API):
    """兜底处理器：对未登记路径的任意 HTTP 动词统一抛出 NOT_FOUND，避免静默 200 或方法泄露，UnknownAPI
    的失败路径返回稳定错误。
    UnknownAPI 实现于 apps/srv/src/veriq_server/app.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    async def get(self, *args: str) -> None:
        """拒绝未知路径上的 GET（以及其他动词别名），返回 404 问题对象给客户端，UnknownAPI.get 的失败路径返回稳定错误。
        get 实现于

        apps/srv/src/veriq_server/app.py：请按该符号的输入校验、错误码与调用方契约阅读，勿假设通用成功默认值。
        """
        raise Problem(404, "NOT_FOUND", "API endpoint not found")

    head = get
    post = get
    patch = get
    delete = get
    put = get


# 动作表保留历史离线夹具使用的处理器选择。正式 HTTP 路径及方法仍由下方应用工厂登记，表项本身不开放端点。
_ACTION_HANDLERS: dict[str, type[API]] = {
    "mcp-review": McpReviewAPI,
    "mcp-decision": McpReviewAPI,
    "version-options": ResourceVersionOptionsAPI,
    "version-option": ResourceVersionOptionsAPI,
    "table-queries": TableQueryAPI,
    "table-query": TableQueryAPI,
    "table-import-preview": TableQueryAPI,
    "operations-metrics": OperationsAPI,
    "execution-plans": ExecutionPlanAPI,
    "execution-plan": ExecutionPlanAPI,
    "resolve-plan": ExecutionPlanAPI,
    "plan-trigger": TriggerAPI,
    "ci-report": CIReportAPI,
    "ci-junit": CIReportAPI,
    "native-result-imports": NativeImportAPI,
    "native-result-import-uploads": NativeImportUploadAPI,
    "result-import-uploads": ImportUploadAPI,
    "result-imports": ImportAPI,
    "issuer-trust": NativeBundleAPI,
    "native-bundle-download": NativeBundleAPI,
    "bundles": BundleAPI,
    "bundle-history": BundleAPI,
    "bundle": BundleAPI,
    "bundle-manifest": BundleAPI,
    "bundle-download": BundleAPI,
    "dataset-http": HttpDatasetAPI,
    "dataset-static": StaticDatasetAPI,
    "report": ReportAPI,
    "report-cases": ReportAPI,
    "report-header": ReportAPI,
    "report-artifacts": ReportAPI,
    "report-artifact": ReportAPI,
    "report-history": ReportAPI,
    "report-stream": ReportAPI,
    "report-audit": ReportAPI,
    "report-display": ReportAPI,
    "attempt-audit": AttemptAuditAPI,
    "runs": RunAPI,
    "run": RunAPI,
    "run-cancel": RunAPI,
    "finish": ExecutionAPI,
    "events": ExecutionAPI,
    "upload-create": ExecutionAPI,
    "upload-chunk": ExecutionAPI,
    "content": ExecutionAPI,
    "claim": ExecutionAPI,
    "activate": ExecutionAPI,
    "heartbeat": ExecutionAPI,
    "reconcile": ExecutionAPI,
    "expired-leases/reap": ExecutionAPI,
    "fixture-cleanups/reconcile": ExecutionAPI,
    "capacity/reconcile": ExecutionAPI,
    "artifacts/expire": ExecutionAPI,
    "lifecycle/expire": ExecutionAPI,
    "service-accounts": ServiceAccountAPI,
    "service-token-issue": ServiceAccountAPI,
    "service-account-disable": ServiceAccountAPI,
    "service-token-revoke": ServiceAccountAPI,
    "service-enroll": DeviceAPI,
    "enrollment-request": DeviceAPI,
    "enrollment-poll": DeviceAPI,
    "device-info": DeviceAPI,
    "device-rotate": DeviceAPI,
    "device-logout": DeviceAPI,
    "enrollment-inspect": EnrollmentAPI,
    "enrollment-approve": EnrollmentAPI,
    "runtimes": RuntimeAPI,
    "runtime": RuntimeAPI,
    "runtime-grants": RuntimeAPI,
    "runtime-trust": RuntimeAPI,
    "runtime-delivery": RuntimeAPI,
    "runtime-revoke": RuntimeAPI,
    "auth-adapters": AuthAdapterAPI,
    "auth-adapter-revoke": AuthAdapterAPI,
    "credentials": CredentialAPI,
    "credential-versions": CredentialAPI,
    "credential-revoke": CredentialAPI,
    "credential-resolve": CredentialResolveAPI,
    "dataset-copies": ResourceAPI,
    "http-preview": ResourceAPI,
    "resources": ResourceAPI,
    "resource": ResourceAPI,
    "draft": ResourceAPI,
    "validation-preview": ResourceAPI,
    "validate": ResourceAPI,
    "publish": ResourceAPI,
    "versions": ResourceAPI,
    "version": ResourceAPI,
    "dependents": ResourceAPI,
    "job": ResourceAPI,
    "validation-receipt": ResourceAPI,
    "compiled-source": ResourceAPI,
    "compiled-files": ResourceAPI,
    "workspaces": WorkspaceAPI,
    "workspace": WorkspaceAPI,
    "members": WorkspaceAPI,
    "member": WorkspaceAPI,
    "invitations": WorkspaceAPI,
    "invitation": WorkspaceAPI,
    "accept-invitation": WorkspaceAPI,
    "setup": AuthAPI,
    "session": AuthAPI,
    "login": AuthAPI,
    "logout": AuthAPI,
    "reset-request": AuthAPI,
    "reset-confirm": AuthAPI,
    "oauth-config": AuthAPI,
    "account": AccountAPI,
    "sessions": AccountAPI,
    "password": AccountAPI,
    "revoke-own": AccountAPI,
    "revoke-session": AccountAPI,
    "users": AdminAPI,
    "user": AdminAPI,
    "reset-link": AdminAPI,
    "revoke-user": AdminAPI,
    "health": HealthAPI,
    "live": HealthAPI,
}
_PREFIX_HANDLERS: tuple[tuple[str, type[API]], ...] = (
    ("agent-", AgentAPI),
    ("notification-", NotificationAPI),
    ("ai-", AiAPI),
)


def handler_for(action: str) -> type[API]:
    """先按完整动作匹配，再识别代理、通知和 AI 的保留前缀。其余动作交给统一的结构化错误处理器。"""
    handler = _ACTION_HANDLERS.get(action)
    if handler is not None:
        return handler
    for prefix, handler in _PREFIX_HANDLERS:
        if action.startswith(prefix):
            return handler
    return UnknownAPI


def make_app(settings: Settings, db: Database, delivery: Delivery | None = None) -> Application:
    """构建唯一 Tornado Application 并在接受请求前校验正式静态发布输入，按既有动作表注入全部 API 依赖；
    新增文件与页面路由不创建第二工厂，也不替换原有身份、投递或调度控制插槽。

    静态预检先于路由与应用创建，生产缺包必须立即失败。delivery 的显式注入优先级仍高于 SMTP 配置默认值。既有 action 与
    handler_for 映射保留，避免接口在装配中丢失。
    健康与构建信息匿名端点位于普通业务路由之前。未知 api/internal 路径在静态处理之前封闭。公开文件路径来自已验证的库存集
    合，不来自磁盘扫描扩权。SPA 路径精确登记，不能通过客户端星号路由无限 fallback。
    应用仍启用原有 CSRF Cookie 和正式 Secure+Strict 属性。日志只记录既有请求关联与耗时，不增加配置或路径载荷。export
    Semaphore、ResetDispatcher
    与证明校验器继续使用原有实例职责。
    """
    published_site = load_published_site(settings)
    delivery = delivery or (SMTPDelivery(settings) if settings.smtp_host else None)
    reset_dispatcher = ResetDispatcher(db, settings, delivery)
    routes = [
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/mcp-operations/([0-9a-fA-F-]{36})",
            "mcp-review",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/mcp-operations/([0-9a-fA-F-]{36})/decision",
            "mcp-decision",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/table-queries/import-preview",
            "table-import-preview",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resource-version-options",
            "version-options",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resource-version-options/([0-9a-fA-F-]{36})",
            "version-option",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/turns/([0-9a-fA-F-]{36})",
            "agent-turn",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/table-queries",
            "table-queries",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/table-queries/([0-9a-fA-F-]{36})",
            "table-query",
            ("GET", "PUT", "DELETE"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans/resolve",
            "resolve-plan",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans",
            "execution-plans",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans/([0-9a-fA-F-]{36})",
            "execution-plan",
            ("GET", "PUT", "DELETE"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans/([0-9a-fA-F-]{36})/trigger",
            "plan-trigger",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/ci-report",
            "ci-report",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/junit",
            "ci-junit",
            ("GET",),
        ),
        ("/api/v1/runtime/issuer", "issuer-trust", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/bundles", "bundle-history", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/bundles/([0-9a-fA-F-]{36})", "bundle", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/settings", "agent-settings", ("GET", "PUT")),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions", "agent-sessions", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})",
            "agent-session",
            ("GET", "DELETE", "PATCH"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/turns",
            "agent-turns",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/turns/stream",
            "agent-turn-stream",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})"
            "/turns/([0-9a-fA-F-]{36})/confirm",
            "agent-confirm",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/tasks",
            "agent-tasks",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})"
            "/tasks/([0-9a-fA-F-]{36})/stop",
            "agent-task-stop",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})"
            "/turns/([0-9a-fA-F-]{36})/workspace-form",
            "agent-workspace-form",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/providers", "ai-providers", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/providers/([0-9a-fA-F-]{36})",
            "ai-provider",
            ("GET", "PUT", "DELETE"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/providers/([0-9a-fA-F-]{36})/connection-tests",
            "ai-connection",
            ("POST",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/context", "ai-context", ("POST",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations", "ai-generations", ("POST", "GET")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations/([0-9a-fA-F-]{36})",
            "ai-generation",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations/([0-9a-fA-F-]{36})/review",
            "ai-review",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations/([0-9a-fA-F-]{36})/cancel",
            "ai-cancel",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/reconcile",
            "attempt-audit",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/report/header",
            "report-header",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/report/cases",
            "report-cases",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/report",
            "report",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/display",
            "report-display",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/events/stream",
            "report-stream",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/history",
            "report-history",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/artifacts",
            "report-artifacts",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/artifacts/([0-9a-fA-F-]{36})",
            "report-artifact",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/audit", "report-audit", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runs", "runs", ("GET", "POST")),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})", "run", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/cancel",
            "run-cancel",
            ("POST",),
        ),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/datasets/http", "dataset-http", ("POST",)),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/datasets/static",
            "dataset-static",
            ("POST",),
        ),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/finish", "finish", ("POST",)),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/events", "events", ("POST",)),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/artifact-uploads",
            "upload-create",
            ("POST",),
        ),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/artifact-uploads/([0-9a-fA-F-]{36})",
            "upload-chunk",
            ("PUT",),
        ),
        (
            "/api/v1/runtime/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/content/([0-9a-f]{64})",
            "content",
            ("GET",),
        ),
        ("/internal/v1/maintenance/expired-leases/reap", "expired-leases/reap", ("POST",)),
        (
            "/internal/v1/maintenance/fixture-cleanups/reconcile",
            "fixture-cleanups/reconcile",
            ("POST",),
        ),
        ("/internal/v1/maintenance/capacity/reconcile", "capacity/reconcile", ("POST",)),
        ("/internal/v1/maintenance/artifacts/expire", "artifacts/expire", ("POST",)),
        ("/internal/v1/maintenance/lifecycle/expire", "lifecycle/expire", ("POST",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/operations/metrics",
            "operations-metrics",
            ("GET",),
        ),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/reconcile", "reconcile", ("POST",)),
        ("/api/v1/runtime/jobs/claim", "claim", ("POST",)),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/activate", "activate", ("POST",)),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/heartbeat", "heartbeat", ("POST",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/credential-delivery",
            "runtime-delivery",
            ("PUT",),
        ),
        ("/api/v1/runtime/enrollments/service", "service-enroll", ("POST",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts",
            "service-accounts",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts/([0-9a-fA-F-]{36})/tokens",
            "service-token-issue",
            ("POST", "GET"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts/([0-9a-fA-F-]{36})/disable",
            "service-account-disable",
            ("POST",),
        ),
        (
            (
                "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts/([0-9a-fA-F-]{36})/tokens/([0-9a-fA-F-]{36})/re"
                "voke"
            ),
            "service-token-revoke",
            ("POST",),
        ),
        ("/api/v1/runtime/enrollments", "enrollment-request", ("POST",)),
        ("/api/v1/runtime/enrollments/poll", "enrollment-poll", ("POST",)),
        ("/api/v1/runtime/enrollments/inspect", "enrollment-inspect", ("POST",)),
        ("/api/v1/runtime/enrollments/([0-9a-fA-F-]{36})/approve", "enrollment-approve", ("POST",)),
        ("/api/v1/runtime/self", "device-info", ("GET",)),
        ("/api/v1/runtime/token/rotate", "device-rotate", ("POST",)),
        ("/api/v1/runtime/logout", "device-logout", ("POST",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes", "runtimes", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})", "runtime", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/grants",
            "runtime-grants",
            ("PUT",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/trust",
            "runtime-trust",
            ("PUT",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/revoke",
            "runtime-revoke",
            ("POST",),
        ),
        ("/api/v1/setup", "setup", ("GET", "POST")),
        ("/api/v1/auth/login", "login", ("POST",)),
        ("/api/v1/auth/oauth/config", "oauth-config", ("GET",)),
        ("/api/v1/auth/session", "session", ("GET",)),
        ("/api/v1/auth/logout", "logout", ("POST",)),
        ("/api/v1/auth/password-reset", "reset-request", ("POST",)),
        ("/api/v1/auth/password-reset/confirm", "reset-confirm", ("POST",)),
        ("/api/v1/account", "account", ("GET",)),
        ("/api/v1/account/password", "password", ("POST",)),
        ("/api/v1/account/sessions", "sessions", ("GET",)),
        ("/api/v1/account/sessions/revoke", "revoke-own", ("POST",)),
        ("/api/v1/account/sessions/([0-9a-fA-F-]{36})", "revoke-session", ("DELETE",)),
        ("/api/v1/notifications", "notification-list", ("GET",)),
        ("/api/v1/notifications/read-all", "notification-read-all", ("POST",)),
        ("/api/v1/notifications/agent-seen", "notification-agent-seen", ("POST",)),
        ("/api/v1/notifications/stream", "notification-stream", ("POST",)),
        (
            "/api/v1/notifications/([0-9a-fA-F-]{8}(?:-[0-9a-fA-F-]{4}){3}-[0-9a-fA-F-]{12})",
            "notification-detail",
            ("GET",),
        ),
        (
            "/api/v1/notifications/([0-9a-fA-F-]{8}(?:-[0-9a-fA-F-]{4}){3}-[0-9a-fA-F-]{12})/read",
            "notification-read",
            ("POST",),
        ),
        (
            "/api/v1/notifications/([0-9a-fA-F-]{8}(?:-[0-9a-fA-F-]{4}){3}-[0-9a-fA-F-]{12})/accept",
            "notification-accept",
            ("POST",),
        ),
        ("/api/v1/admin/users", "users", ("GET", "POST")),
        ("/api/v1/admin/users/([0-9a-fA-F-]{36})/reset-link", "reset-link", ("POST",)),
        ("/api/v1/admin/users/([0-9a-fA-F-]{36})/sessions/revoke", "revoke-user", ("POST",)),
        ("/api/v1/admin/users/([0-9a-fA-F-]{36})", "user", ("PATCH",)),
        ("/api/v1/health/ready", "health", ("GET",)),
        ("/api/v1/health/live", "live", ("GET",)),
        ("/api/v1/auth/invitations/accept", "accept-invitation", ("POST",)),
        ("/api/v1/workspaces", "workspaces", ("GET", "POST")),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/members", "members", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/members/([0-9a-fA-F-]{36})",
            "member",
            ("PUT", "DELETE"),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/invitations", "invitations", ("POST", "GET")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/invitations/([0-9a-fA-F-]{36})",
            "invitation",
            ("DELETE",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})", "workspace", ("GET", "PATCH", "DELETE")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/dataset-copies",
            "dataset-copies",
            ("GET", "POST"),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/resources", "resources", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})",
            "resource",
            ("GET", "PATCH"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/http-preview",
            "http-preview",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/draft",
            "draft",
            ("GET", "PUT"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/validation-preview",
            "validation-preview",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/validate",
            "validate",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/publish",
            "publish",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/versions",
            "versions",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/dependents",
            "dependents",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/"
            "versions/([0-9a-fA-F-]{36})/compiled-source/files",
            "compiled-files",
            ("GET",),
        ),
        (
            (
                "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/versions/([0-9a-fA-F-]{36})/compile"
                "d-source"
            ),
            "compiled-source",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/versions/([0-9a-fA-F-]{36})",
            "version",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/jobs/([0-9a-fA-F-]{36})", "job", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/jobs/([0-9a-fA-F-]{36})/validation-receipt",
            "validation-receipt",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/credentials", "credentials", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/credentials/([A-Za-z_][A-Za-z0-9_-]{0,159})/versions",
            "credential-versions",
            ("POST",),
        ),
        (
            (
                "/api/v1/workspaces/([0-9a-fA-F-]{36})/credentials/([A-Za-z_][A-Za-z0-9_-]{0,"
                "159})/versions/([0-9a-fA-F-]{36})/revoke"
            ),
            "credential-revoke",
            ("POST",),
        ),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/credentials/resolve",
            "credential-resolve",
            ("POST",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/auth-adapters", "auth-adapters", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/auth-adapters/([0-9a-fA-F-]{36})/revoke",
            "auth-adapter-revoke",
            ("POST",),
        ),
    ]

    handlers = [
        (
            "/health/live",
            HealthAPI,
            {"config": settings, "db": db, "action": "public-live", "methods": ("GET",)},
        ),
        (
            "/health/ready",
            HealthAPI,
            {"config": settings, "db": db, "action": "public-ready", "methods": ("GET",)},
        ),
        (
            "/api/v1/build-info",
            BuildInfoAPI,
            {"config": settings, "db": db, "action": "build-info", "methods": ("GET", "HEAD")},
        ),
        (
            "/api/v1/examples/sample-workspace",
            SampleWorkspaceExampleAPI,
            {
                "config": settings,
                "db": db,
                "action": "sample-workspace-example",
                "methods": ("GET",),
            },
        ),
    ] + [
        (
            path,
            handler_for(action),
            {"config": settings, "db": db, "action": action, "methods": methods},
        )
        for path, action, methods in routes
    ]
    # API 与内部命名空间先封闭未知路径，再登记清单文件和精确 SPA 路由，最终结构化兜底保持所有旧错误语义；
    # 生产入口绝不接管未经登记的页面或证据下载。静态描述只在生产模式存在，因此开发 API 启动不读取 dist，也不依赖
    # Node 或浏览器。原有投递调度、导出并发和身份校验插槽继续由下方唯一 Application 实例保存。
    handlers.append((r"/(?:api|internal)(?:/.*)?", UnknownAPI, {"config": settings, "db": db}))
    if published_site is not None:
        static_options = {"config": settings, "db": db, "site": published_site}
        public_paths = "|".join(re.escape(path) for path in sorted(published_site.public_files))
        handlers.append((r"/(" + public_paths + r")", PublishedFileHandler, static_options))
        spa_options = {**static_options, "spa": True}
        handlers.extend((re.escape(path), PublishedFileHandler, spa_options) for path in SPA_PATHS)
        handlers.append((SPA_RESOURCE_DETAIL_PATTERN, PublishedFileHandler, spa_options))
    handlers.append((r"/.*", UnknownAPI, {"config": settings, "db": db}))
    application = _ControlApplication(
        handlers,
        published_site=published_site,
        readiness_monitor=ReadinessMonitor(settings, db, published_site),
        xsrf_cookies=True,
        xsrf_cookie_kwargs={"secure": settings.environment == "production", "samesite": "Strict"},
        cookie_secret=settings.signing_key.get_secret_value(),
        log_function=request_log,
        compress_response=False,
        mail_delivery=delivery,
        reset_dispatcher=reset_dispatcher,
        notification_watcher=NotificationWatcher(db),
        table_query_sweeper=TableQuerySweeper(db),
        employee_oauth_verifier=(
            OAuthVerifier(settings.employee_oauth) if settings.employee_oauth else None
        ),
        mcp_approval_bindings=configured_approval_bindings(settings),
        identity_reference_registry=IdentityRegistry(),
        bundle_export_slots=asyncio.Semaphore(2),
        attempt_proof_verifier=DatabaseAttemptProofVerifier(settings),
    )
    application.settings["table_query_sweeper"].start()
    return application
