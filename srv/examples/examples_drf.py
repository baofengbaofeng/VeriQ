"""The current employee reads fixed sample data from the installed package."""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.examples.resources import sample_package
from srv.transport.native_control import NativeAPIView
from srv.core.problem import Problem


class SampleWorkspaceExample(NativeAPIView):
    """Provide callers with completed employee authentication the workspace sample published with the current release.

    Inventory; the sample stays within a fixed range of the application install directory.
    """

    def get(self, request: Request) -> Response:
        """Read public response data from the sample location agreed on by the current installation inventory.

        Returning a fixed error when a resource is missing, corrupt, or unreadable.
        """
        # The DRF base class performs employee authentication first; the sample file and response content come from the
        # same published inventory, and the caller cannot supply new path parameters.
        del request
        try:
            return Response(sample_package())
        except (OSError, ValueError, TypeError, AttributeError):
            raise Problem(
                503, "SAMPLE_RESOURCES_UNAVAILABLE", "Bundled sample resources are unavailable"
            ) from None


def example_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the sample workspace example read handler."""
    return {("sample-workspace-example", "GET"): SampleWorkspaceExample.as_view()}
