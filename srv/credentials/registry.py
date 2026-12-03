"""冻结执行角色到可用的认证适配器和凭据版本。浏览器单点登录还需校验目标环境的来源，以防把身份交给另一站点。"""

from typing import Any
from urllib.parse import urlsplit
from srv.core.problem import Problem




def uses_browser_sso(role: dict[str, Any], adapters: list[dict[str, Any]]) -> bool:
    """按角色固定的适配器版本确定认证模式，同一环境内未选中的其他角色不参与当前证据和浏览器能力判断。"""
    return any(
        item["versionId"] == role["authAdapterVersionId"]
        and item["configuration"]["kind"] == "BROWSER_SSO"
        for item in adapters
    )


def _base_origin(url: str) -> str | None:
    """把业务页面和身份验证接口的基址还原为来源，保留非默认端口并拒绝包含用户信息的无效或不完整地址。"""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    hostname = parts.hostname
    if parts.scheme not in {"http", "https"} or not hostname or parts.username is not None:
        return None
    host = f"[{hostname}]" if ":" in hostname else hostname
    default_port = 443 if parts.scheme == "https" else 80
    suffix = f":{port}" if port is not None and port != default_port else ""
    return f"{parts.scheme}://{host}{suffix}"


def validate_browser_sso_scope(environment: dict[str, Any], adapters: list[dict[str, Any]]) -> None:
    """环境冻结和派单均复查浏览器身份站点，区分可获得账号密码的登录端与只接收回跳或会话的业务来源。"""
    fixture = environment.get("fixtureIdentity")
    if fixture and uses_browser_sso(fixture, adapters):
        raise Problem(422, "SSO_FIXTURE_UNSUPPORTED", "Fixture identity requires an HTTP adapter")
    identity_origins = {
        item["configuration"]["idpOrigin"]
        for item in adapters
        if item["configuration"]["kind"] == "BROWSER_SSO"
    }
    if not identity_origins:
        return
    business_origins = {
        _base_origin(environment["baseURL"]),
        _base_origin(environment["apiBaseURL"]),
    }
    allowed = set(environment["allowedOrigins"])
    if business_origins & identity_origins or not (business_origins | identity_origins) <= allowed:
        raise Problem(
            422,
            "SSO_ORIGIN_NOT_ALLOWED",
            "Browser SSO requires separate allowed application and identity origins",
        )
