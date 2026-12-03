"""公开和兼容探针共用就绪监视器与启动时已验证的发行描述。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.config.published_site import PublishedSite
from srv.transport.native_control import NativeAPIView, native_state
from srv.operations.readiness import ReadinessMonitor
from srv.core.problem import Problem


class _AnonymousProbe(NativeAPIView):
    authentication_classes = []
    database_required = False
    public_checks = True


class Liveness(_AnonymousProbe):
    """存活探针只反映当前控制进程已经能够接收请求，数据库与发布路径另由就绪探针按独立预算核对。"""

    def get(self, request: Request) -> Response:
        """按当前绑定的公开或兼容探针形状报告进程存活，避免旧监控调用方收到不同的字段或状态语义。"""
        # DRF 按调用约定传入原请求，存活形状由路由装配设置，不允许从动态路径或查询参数改变探针契约。
        del request
        if self.public_checks:
            return Response({"status": "ok", "checks": {"process": True}})
        return Response({"alive": True})


class Readiness(_AnonymousProbe):
    monitor: ReadinessMonitor | None = None

    def get(self, request: Request) -> Response:
        monitor = self.monitor
        assert monitor is not None
        payload = Response({})

        async def measure() -> None:
            checks = await monitor.check()
            ready = all(checks.values())
            if self.public_checks:
                payload.data = {"status": "ok" if ready else "degraded", "checks": checks}
                payload.status_code = 200 if ready else 503
            elif ready:
                payload.data = {"ready": True}
            else:
                raise Problem(500, "READINESS_UNAVAILABLE", "Readiness check failed")

        native_state(request).after_commit = measure
        return payload


class BuildIdentity(_AnonymousProbe):
    """从通过检查的静态发布库存提供安装身份，开发实例缺少任何发布清单时返回固定错误供客户端识别。"""

    site: PublishedSite | None = None

    def get(self, request: Request) -> Response:
        """直接返回经过静态库存验证的公开构建元数据，保持实际安装版本、源码身份和前端构建摘要一致。"""
        # 构建探针从当前应用实例的发布库存读取版本，调用方提供的请求路径或参数不能替换已授权的公开资源。
        del request
        if self.site is None:
            raise Problem(
                503, "BUILD_INFO_UNAVAILABLE", "Development server has no published frontend build"
            )
        return Response(self.site.build_info)


def health_views(
    monitor: ReadinessMonitor,
    site: PublishedSite | None,
) -> dict[tuple[str, str], Callable[..., Response]]:
    build = BuildIdentity.as_view(site=site)
    return {
        ("public-live", "GET"): Liveness.as_view(),
        ("live", "GET"): Liveness.as_view(public_checks=False),
        ("public-ready", "GET"): Readiness.as_view(monitor=monitor),
        ("health", "GET"): Readiness.as_view(monitor=monitor, public_checks=False),
        ("build-info", "GET"): build,
        ("build-info", "HEAD"): build,
    }
