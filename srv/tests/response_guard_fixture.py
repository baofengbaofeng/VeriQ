"""保护真实 HTTP 回归的响应正文、诊断和流内容，统一检查签发前后不得再次暴露的合成凭据。"""

import json
from typing import Any

import httpx
import pytest

_PRIVATE = "synthetic-private-report-expiry-proof"
_RAW_TRACE = f"protocol-fixture-bytes: {_PRIVATE}".encode()
_FIXTURE_POSTS = {
    "/api/v1/setup": (201, ()),
    "/api/v1/auth/login": (200, ("csrfToken",)),
    "/api/v1/workspaces": (201, ()),
    "/api/v1/runtime/enrollments": (201, ("deviceCode", "userCode")),
    "/api/v1/runtime/enrollments/poll": (200, ("deviceToken",)),
    "/api/v1/runtime/jobs/claim": (200, ("leaseToken",)),
}


def _fixture_response(request: httpx.Request) -> tuple[int | None, tuple[str, ...]]:
    """识别复用夹具的造数请求并预先验证预期状态，正常签发只能在明确成功的指定字段返回一次性凭据。"""
    path = request.url.path
    if request.method == "POST":
        if path.startswith("/api/v1/runtime/enrollments/") and path.endswith("/approve"):
            return 200, ()
        if path.startswith("/api/v1/runtime/attempts/") and path.endswith("/artifact-uploads"):
            return 201, ()
        return _FIXTURE_POSTS.get(path, (None, ()))
    if request.method == "PUT" and "/artifact-uploads/" in path:
        return 200, ()
    return None, ()


def _read_json(response: httpx.Response) -> dict[str, Any]:
    """解析信封时使用固定失败信息，未知的非结构化正文以及未成功登记的一次性凭据不会进入回溯。"""
    try:
        value = response.json()
    except ValueError:
        raise pytest.fail.Exception("Fixture response was not valid JSON", pytrace=False) from None
    if not isinstance(value, dict):
        pytest.fail("Fixture response must be a JSON object", pytrace=False)
    return value


class FixtureGuard:
    """跟踪同一夹具已知的设备、会话及租约凭据，员工读取不发送这些令牌时也继续保护响应诊断。"""

    def __init__(self) -> None:
        """初始化隔离的合成私有值集合，每个 HTTP 夹具只记录自己的签发值并在其所有请求期间复用。"""
        self._known = {_PRIVATE, "a" * 64, "b" * 64, "operator-secret", "Long password 123!"}

    def check(self, text: str, request: httpx.Request) -> None:
        """同时检查当前请求所用的凭据和之前签发的值，正文与流帧均在 JSON 解析及断言比较之前扫描。"""
        candidates = (
            *self._known,
            request.headers.get("authorization", "").removeprefix("Bearer "),
            request.headers.get("x-veriq-lease-token", ""),
            request.headers.get("x-csrf-token", ""),
            *(
                part.partition("=")[2].strip()
                for part in request.headers.get("cookie", "").split(";")
            ),
        )
        if any(value and value in text for value in candidates):
            pytest.fail("Response exposed private fixture data", pytrace=False)

    def _issued_text(self, response: httpx.Response, fields: tuple[str, ...]) -> str:
        """仅从签发成功信封的约定字段摘除预期明文，同一值出现在其它字段或之后的响应时仍触发保护。"""
        body = _read_json(response)
        data = body.get("data")
        if not isinstance(data, dict):
            pytest.fail("Fixture issuance response is missing its data object", pytrace=False)
        masked = data.copy()
        for field in fields:
            value = masked.pop(field, None)
            if not isinstance(value, str) or not value:
                pytest.fail("Fixture issuance response is missing its credential", pytrace=False)
            self._known.add(value)
        return json.dumps({**body, "data": masked})

    def _check_headers(self, response: httpx.Response, session_cookie: str | None = None) -> None:
        """只豁免正常登录成功时明确定义的会话 Cookie 值，其它响应头保持与正文相同的凭据保护。"""
        for field, value in response.headers.multi_items():
            if field == "set-cookie" and session_cookie:
                value = value.removeprefix(f"veriq_session={session_cookie};")
            self.check(value, response.request)

    async def buffered(self, response: httpx.Response) -> None:
        """在旧造数助手读取正文之前保护响应并截住状态失败，实时流只在之后逐行读取以避免提前缓冲。"""
        request = response.request
        if response.status_code == 200 and request.url.path.endswith("/events/stream"):
            self._check_headers(response)
            return
        await response.aread()
        expected, fields = _fixture_response(request)
        cookie = None
        if fields == ("csrfToken",) and response.status_code == expected:
            cookie = response.cookies.get("veriq_session")
            if cookie:
                self._known.add(cookie)
        if response.status_code == expected and fields:
            self.check(self._issued_text(response, fields), request)
        elif not (
            request.method == "GET"
            and "/artifacts/" in request.url.path
            and response.status_code == 200
            and response.content == _RAW_TRACE
        ):
            self.check(response.text, request)
        self._check_headers(response, cookie)
        if expected is not None and response.status_code != expected:
            pytest.fail("Fixture HTTP request returned an unexpected status", pytrace=False)
