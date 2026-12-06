"""Extract bounded device categories and numeric versions from employee session requests.

Metadata for public labels and search is unified, while raw header content stays isolated.
"""

import re
from collections.abc import Mapping

# Compatibility tokens often appear alongside the real browser name; match derived clients with
# Chromium or Safari tokens first to avoid misclassifying known values.
_BROWSERS = (
    ("ELECTRON", ("electron/",)),
    ("EDGE", ("edg/", "edga/", "edgios/", "edge/")),
    ("OPERA", ("opr/", "opera/")),
    ("FIREFOX", ("firefox/", "fxios/")),
    ("CHROMIUM", ("chromium/",)),
    ("CHROME", ("chrome/", "crios/", "headlesschrome/")),
    ("SAFARI", ("safari/",)),
)

# Mobile browsers usually send desktop- or Linux-compatible tokens; match the dedicated iOS,
# Android, and ChromeOS system tokens first.
_SYSTEMS = (
    ("IOS", ("iphone", "ipad", "ipod")),
    ("WINDOWS", ("windows",)),
    ("ANDROID", ("android",)),
    ("CHROMEOS", ("cros ",)),
    ("MACOS", ("macintosh", "mac os x")),
    ("LINUX", ("linux",)),
)


def _match_category(header: str, categories: tuple[tuple[str, tuple[str, ...]], ...]) -> str:
    """Match request tokens to one bounded category in declaration order.

    Unknown input falls into a common bucket, and stored labels are only server-predefined.
    """
    return next(
        (family for family, tokens in categories if any(token in header for token in tokens)),
        "OTHER",
    )


def classify_session_client(user_agent: str) -> tuple[str | None, str | None]:
    """A missing header means nothing is recorded, and a non-empty header returns only bounded categories.

    The range used for matching is truncated so abnormally long headers do not raise processing cost.
    """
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


def _browser_version(headers: Mapping[str, str], ua: str, browser: str | None) -> str | None:
    """Prefer full version client hints and trim frozen Chromium versions to the known major version."""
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
    return browser_version


def session_client_metadata(headers: Mapping[str, str]) -> dict[str, str]:
    """Prefer the Client Hints the browser allows.

    UA compatibility values only provide known information, and frozen system versions do not
    masquerade as the actual version.
    """
    ua = headers.get("User-Agent", "")[:1024]
    browser, system = classify_session_client(ua)
    result = {
        key: value for key, value in (("browser", browser), ("operating_system", system)) if value
    }
    browser_version = _browser_version(headers, ua, browser)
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
