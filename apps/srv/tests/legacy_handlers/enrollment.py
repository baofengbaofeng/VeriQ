"""为历史离线设备 HTTP 测试保留 Bearer 请求的传输边界。"""

from veriq_server.service import Problem

from .base import API


class DeviceAPI(API):
    """历史离线归档下载和上传共用的设备请求预处理。"""

    def check_xsrf_cookie(self) -> None:
        """原生客户端使用有界注册密钥或 Authorization Bearer，不校验浏览器 CSRF Cookie；空实现防止 Tornado 默认 Cookie
        CSRF 拦截设备调用。
        """
        pass

    async def prepare(self) -> None:
        """设置请求号与正文上限；仅当显式携带 Origin 时才强制与 public_url 一致；无 Origin 的原生请求放行，有 Origin
        则必须同源。
        """
        self.set_header("X-Request-Id", self.request_id)
        if len(self.request.body) > self.body_limit:
            raise Problem(413, "BODY_TOO_LARGE", "Request body exceeds operation limit")
        origin = self.request.headers.get("Origin")
        if origin and origin != self.config.public_url:
            raise Problem(403, "ORIGIN_FORBIDDEN", "Request origin is not allowed")
