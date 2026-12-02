"""当前员工读取已安装包中的固定样例数据。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from .examples.resources import sample_package
from .native_control import NativeAPIView
from .service import Problem


class SampleWorkspaceExample(NativeAPIView):
    def get(self, request: Request) -> Response:
        try:
            return Response(sample_package())
        except (OSError, ValueError, TypeError, AttributeError):
            raise Problem(
                503, "SAMPLE_RESOURCES_UNAVAILABLE", "Bundled sample resources are unavailable"
            ) from None


def example_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {("sample-workspace-example", "GET"): SampleWorkspaceExample.as_view()}
