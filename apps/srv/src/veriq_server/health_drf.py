"""公开和兼容探针共用就绪监视器与启动时已验证的发行描述。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from .published_site import PublishedSite
from .native_control import NativeAPIView, native_state
from .readiness import ReadinessMonitor
from .service import Problem


class _AnonymousProbe(NativeAPIView):
    authentication_classes = []
    database_required = False
    public_checks = True


class Liveness(_AnonymousProbe):
    def get(self, request: Request) -> Response:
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
    site: PublishedSite | None = None

    def get(self, request: Request) -> Response:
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
