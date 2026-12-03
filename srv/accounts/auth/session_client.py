"""从员工会话请求提取有限设备类别及数字版本，统一公开标签与搜索所需的元数据并隔离原始头正文。"""

import re
from collections.abc import Mapping

# 兼容标记经常与真正浏览器名称同时出现，先匹配带 Chromium 或 Safari 标记的衍生客户端，避免把已知值误分类。
_BROWSERS = (
    ("ELECTRON", ("electron/",)),
    ("EDGE", ("edg/", "edga/", "edgios/", "edge/")),
    ("OPERA", ("opr/", "opera/")),
    ("FIREFOX", ("firefox/", "fxios/")),
    ("CHROMIUM", ("chromium/",)),
    ("CHROME", ("chrome/", "crios/", "headlesschrome/")),
    ("SAFARI", ("safari/",)),
)

# 移动浏览器通常发送兼容桌面或 Linux 的标记，优先匹配 iOS、Android 和 ChromeOS 的专属系统标记。
_SYSTEMS = (
    ("IOS", ("iphone", "ipad", "ipod")),
    ("WINDOWS", ("windows",)),
    ("ANDROID", ("android",)),
    ("CHROMEOS", ("cros ",)),
    ("MACOS", ("macintosh", "mac os x")),
    ("LINUX", ("linux",)),
)


def _match_category(header: str, categories: tuple[tuple[str, tuple[str, ...]], ...]) -> str:
    """按声明顺序把请求标记匹配到一个有限类别，未知输入统一归类，保存的标签仅由服务端预先定义。"""
    return next(
        (family for family, tokens in categories if any(token in header for token in tokens)),
        "OTHER",
    )


def classify_session_client(user_agent: str) -> tuple[str | None, str | None]:
    """缺失头部代表没有记录，非空头部只返回有限分类；截断用于匹配的字符范围，避免异常长头部增加处理成本。"""
    header = user_agent[:1024].strip().lower()
    if not header:
        return None, None
    return _match_category(header, _BROWSERS), _match_category(header, _SYSTEMS)


_VERSION = r"[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}"
_BROWSER_VERSIONS = {
    "ELECTRON": r"electron/",
    "EDGE": r"(?:edg|edga|edgios|edge)/",
    "OPERA": r"(?:opr|version|opera)/",
    "FIREFOX": r"(?:firefox|fxios)/",
    "CHROMIUM": r"chromium/",
    "CHROME": r"(?:chrome|crios|headlesschrome)/",
    "SAFARI": r"version/",
}
_BRANDS = {
    "CHROME": "Google Chrome",
    "CHROMIUM": "Chromium",
    "EDGE": "Microsoft Edge",
    "OPERA": "Opera",
}
_PLATFORMS = {
    "WINDOWS": "Windows",
    "MACOS": "macOS",
    "ANDROID": "Android",
    "CHROMEOS": "Chrome OS",
    "LINUX": "Linux",
}


def _version(value: str) -> str | None:
    value = value.replace("_", ".")
    return value if len(value) <= 32 and re.fullmatch(_VERSION, value) else None


def _extract(header: str, prefix: str) -> str | None:
    match = re.search(prefix + r"([0-9._]+)(?=[\s;)]|$)", header, re.IGNORECASE)
    return _version(match[1]) if match else None


def session_client_metadata(headers: Mapping[str, str]) -> dict[str, str]:
    """优先读取浏览器允许的 Client Hints；UA 兼容值只提供已知信息，冻结的系统版本不冒充实际版本。"""
    ua = headers.get("User-Agent", "")[:1024]
    browser, system = classify_session_client(ua)
    result = {
        key: value for key, value in (("browser", browser), ("operating_system", system)) if value
    }
    browser_version = (
        _extract(ua, _BROWSER_VERSIONS[browser]) if browser in _BROWSER_VERSIONS else None
    )
    brand = _BRANDS.get(browser or "")
    hints = headers.get("Sec-CH-UA-Full-Version-List", "")[:1024]
    if brand and (
        match := re.search(r'"' + re.escape(brand) + r'";\s*v="([^"\r\n]{1,32})"', hints)
    ):
        browser_version = _version(match[1]) or browser_version
    elif browser in _BRANDS and browser_version and browser_version.endswith(".0.0.0"):
        browser_version = browser_version.split(".")[0]
    system_version = None
    platform = headers.get("Sec-CH-UA-Platform", "")[:64].strip('"')
    platform_version = _version(headers.get("Sec-CH-UA-Platform-Version", "")[:64].strip('"'))
    if platform == _PLATFORMS.get(system or "") and platform_version:
        if system == "WINDOWS":
            major = int(platform_version.split(".")[0])
            system_version = "11" if major >= 13 else "10" if 1 <= major <= 10 else None
        else:
            system_version = platform_version
    elif system == "IOS":
        system_version = _extract(ua, r"(?:cpu (?:iphone )?os|iphone os)\s+")
    elif system == "MACOS":
        system_version = _extract(ua, r"mac os x\s+")
        if system_version in {"10.15", "10.15.7"}:
            system_version = None
    elif system == "ANDROID":
        system_version = _extract(ua, r"android\s+")
        if browser in _BRANDS and system_version == "10":
            system_version = None
    elif system == "CHROMEOS":
        system_version = _extract(ua, r"cros\s+[^\s]+\s+")
    if browser_version:
        result["browser_version"] = browser_version
    if system_version:
        result["operating_system_version"] = system_version
    return result
