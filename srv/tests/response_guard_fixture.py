"""Protect the response bodies, diagnostics, and stream content of real HTTP regressions.

Uniformly check synthetic credentials that must not be exposed again before or after issuance.
"""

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
    """Recognize fixture-seeding requests that reuse the guard and validate the expected status.

    Normal issuance returns a one-time credential only in the designated fields on explicit success.
    """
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
    """Use a fixed failure message when parsing envelopes.

    Unknown unstructured bodies and one-time credentials that were not registered do not enter the traceback.
    """
    try:
        value = response.json()
    except ValueError:
        raise pytest.fail.Exception("Fixture response was not valid JSON", pytrace=False) from None
    if not isinstance(value, dict):
        pytest.fail("Fixture response must be a JSON object", pytrace=False)
    return value


class FixtureGuard:
    """Track the device, session, and lease credentials known to the same fixture.

    Continue to protect response diagnostics even when employee reads do not send those tokens.
    """

    def __init__(self) -> None:
        """Initialize an isolated set of synthetic private values.

        Each HTTP fixture records only its own issued values and reuses them across all its requests.
        """
        self._known = {_PRIVATE, "a" * 64, "b" * 64, "operator-secret", "Long password 123!"}

    def check(self, text: str, request: httpx.Request) -> None:
        """Check both the credentials used by the current request and previously issued values.

        Scan bodies and stream frames before JSON parsing and assertion comparison.
        """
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
        """Remove expected plaintext only from the designated fields of a successful issuance envelope.

        The same value still triggers protection if it appears in other fields or later responses.
        """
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
        """Exempt only the session cookie value explicitly defined by a successful normal login.

        Other response headers keep the same credential protection as bodies.
        """
        for field, value in response.headers.multi_items():
            if field == "set-cookie" and session_cookie:
                value = value.removeprefix(f"veriq_session={session_cookie};")
            self.check(value, response.request)

    async def buffered(self, response: httpx.Response) -> None:
        """Protect the response and intercept status failures before the legacy seeding helper reads the body.

        Read live streams line by line only afterward to avoid premature buffering.
        """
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
