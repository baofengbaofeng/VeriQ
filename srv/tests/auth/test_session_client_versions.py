"""Client versions store only bounded numeric summaries and stay compatible with old data; tests use no database."""

import pytest

from srv.accounts.auth.session_client import session_client_metadata


@pytest.mark.parametrize(
    ("ua", "expected"),
    [
        ("", {}),
        ("unknown-client/1", {"browser": "OTHER", "operating_system": "OTHER"}),
        (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/142.0.0.0 Safari/537.36",
            {"browser": "CHROME", "operating_system": "MACOS", "browser_version": "142"},
        ),
        (
            "Mozilla/5.0 (Windows NT 10.0) Chrome/142.0.0.0 Edg/142.0.3595.65",
            {"browser": "EDGE", "operating_system": "WINDOWS", "browser_version": "142.0.3595.65"},
        ),
        (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1_2 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1",
            {
                "browser": "SAFARI",
                "operating_system": "IOS",
                "browser_version": "18.1",
                "operating_system_version": "18.1.2",
            },
        ),
        (
            "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) Safari/605.1",
            {"browser": "SAFARI", "operating_system": "IOS", "operating_system_version": "17.5"},
        ),
        (
            "Mozilla/5.0 (Linux; Android 14) Firefox/132.0",
            {
                "browser": "FIREFOX",
                "operating_system": "ANDROID",
                "browser_version": "132.0",
                "operating_system_version": "14",
            },
        ),
        (
            "Mozilla/5.0 (Linux; Android 10; K) Chrome/142.0.0.0",
            {"browser": "CHROME", "operating_system": "ANDROID", "browser_version": "142"},
        ),
        (
            "Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0 Electron/39.1.2",
            {"browser": "ELECTRON", "operating_system": "LINUX", "browser_version": "39.1.2"},
        ),
        (
            "Mozilla/5.0 (X11; CrOS x86_64 15917.65.0) Chrome/142.0.0.0",
            {
                "browser": "CHROME",
                "operating_system": "CHROMEOS",
                "browser_version": "142",
                "operating_system_version": "15917.65.0",
            },
        ),
        ("Chrome/142.0<script>", {"browser": "CHROME", "operating_system": "OTHER"}),
        ("Chrome/" + "9" * 80, {"browser": "CHROME", "operating_system": "OTHER"}),
    ],
)
def test_version_metadata_is_bounded_and_omits_frozen_values(ua, expected):
    assert session_client_metadata({"User-Agent": ua}) == expected


@pytest.mark.parametrize(
    ("platform", "version", "expected"),
    [
        ("macOS", "15.1.2", "15.1.2"),
        ("Windows", "15.0.0", "11"),
        ("Windows", "10.0.0", "10"),
        ("Windows", "0.0.0", None),
    ],
)
def test_client_hints_supply_full_browser_and_known_platform_versions(platform, version, expected):
    ua = (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/142.0.0.0"
        if platform == "macOS"
        else "Mozilla/5.0 (Windows NT 10.0) Chrome/142.0.0.0"
    )
    result = session_client_metadata(
        {
            "User-Agent": ua,
            "Sec-CH-UA-Full-Version-List": '"Not A Brand";v="99.0.0.0", "Google Chrome";v="142.0.7444.175"',
            "Sec-CH-UA-Platform": f'"{platform}"',
            "Sec-CH-UA-Platform-Version": f'"{version}"',
        }
    )
    assert result["browser_version"] == "142.0.7444.175"
    assert result.get("operating_system_version") == expected


def test_mismatched_or_malformed_platform_hint_is_not_saved():
    result = session_client_metadata(
        {
            "User-Agent": "Chrome/142.0.0.0 (Windows NT 10.0)",
            "Sec-CH-UA-Platform": '"macOS"',
            "Sec-CH-UA-Platform-Version": '"15.1.2<script>"',
        }
    )
    assert "operating_system_version" not in result
