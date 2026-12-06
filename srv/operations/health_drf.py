"""Public and compatibility probes share the readiness monitor and the release description validated at startup."""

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
    """The liveness probe only reflects that the current control process can already receive requests; the database.

    Publish paths are checked separately by the readiness probe under independent budgets.
    """

    def get(self, request: Request) -> Response:
        """Report process liveness in the currently bound public or compatibility probe shape.

        Avoiding different field or status semantics for legacy monitoring callers.
        """
        # DRF passes the original request by call convention; the liveness shape is set by route assembly and must not
        # change the probe contract from dynamic paths or query parameters.
        del request
        if self.public_checks:
            return Response({"status": "ok", "checks": {"process": True}})
        return Response({"alive": True})


class Readiness(_AnonymousProbe):
    """Publish readiness from the configured installation and storage monitor."""

    monitor: ReadinessMonitor | None = None

    def get(self, request: Request) -> Response:
        """Return the current readiness checks and the matching HTTP status."""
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
    """Serve the installation identity from the checked static publish inventory.

    Development instances lacking any publish manifest return a fixed error the client can recognize.
    """

    site: PublishedSite | None = None

    def get(self, request: Request) -> Response:
        """Return the public build metadata verified by the static inventory directly.

        Keeping the actual installed version, source identity, and frontend build digest consistent.
        """
        # The build probe reads the version from the current application instance's publish inventory; a request path or
        # parameter supplied by the caller cannot replace the authorized public resource.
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
    """Bind liveness, readiness and release build identity to their production handlers."""
    build = BuildIdentity.as_view(site=site)
    return {
        ("public-live", "GET"): Liveness.as_view(),
        ("live", "GET"): Liveness.as_view(public_checks=False),
        ("public-ready", "GET"): Readiness.as_view(monitor=monitor),
        ("health", "GET"): Readiness.as_view(monitor=monitor, public_checks=False),
        ("build-info", "GET"): build,
        ("build-info", "HEAD"): build,
    }
