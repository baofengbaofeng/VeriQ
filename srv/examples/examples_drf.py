"""当前员工读取已安装包中的固定样例数据。"""

from collections.abc import Callable

from rest_framework.request import Request
from rest_framework.response import Response

from srv.examples.resources import sample_package
from srv.transport.native_control import NativeAPIView
from srv.core.problem import Problem


class SampleWorkspaceExample(NativeAPIView):
    """向完成员工认证的调用者提供随当前发行库存发布的工作区样例，样例保持在应用安装目录的固定范围。"""

    def get(self, request: Request) -> Response:
        """从当前安装库存约定的样例位置读取公开响应数据，遇到缺失、损坏或不可读的资源时返回固定错误。"""
        # DRF 基类先执行员工认证，样例文件及响应内容来自同一已发布库存，调用方无法提供新的路径参数。
        del request
        try:
            return Response(sample_package())
        except (OSError, ValueError, TypeError, AttributeError):
            raise Problem(
                503, "SAMPLE_RESOURCES_UNAVAILABLE", "Bundled sample resources are unavailable"
            ) from None


def example_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {("sample-workspace-example", "GET"): SampleWorkspaceExample.as_view()}
