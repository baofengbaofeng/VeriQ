"""The example importer interacts with the real control service only through an employee session.

All writes carry same-origin and CSRF protections and reject redirects to prevent Cookie, passwords, or credentials from
continuing to be sent to an unintended target.

Cookies are kept only in the current process memory and do not fall into the import progress file. Failures show only
stable server-side error codes, not bodies, passwords, or authentication headers. This client does not call device
receipts or database interfaces and does not compile on behalf of a trusted Runtime.
"""

import http.cookiejar
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterator


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Forbid employee authentication and credential creation requests from being redirected to another address.

    Even a same-origin redirect returned by a proxy or configuration fails explicitly, requiring the operator to fix the
    actual public service address before retrying the import.

    urllib may change the original request to GET by default, breaking write semantics. Returning None turns the call
    path into a controlled HTTP error rather than following the redirect.
    """

    # urllib calls this override with the complete redirect response and destination.
    def redirect_request(  # pylint: disable=too-many-arguments,too-many-positional-arguments
        self, req: Any, fp: Any, code: Any, msg: Any, headers: Any, newurl: Any
    ) -> None:
        """All redirects stay on the current failure path.

        Do not construct a second network request carrying employee context. The unified entry converts the error into a
        fixed diagnostic rather than showing sensitive response bodies.
        """
        return None


class Platform:
    """Wrap the real platform JSON envelope and a temporary Cookie session.

    Callers can only pass relative paths within the fixed API prefix, preventing arbitrary addresses from the
    environment or sample assets from being executed as control-platform requests.

    The production address must be HTTPS; HTTP is allowed only for explicit loopback development. Each response has a
    size limit, each connection has a timeout, and there is no implicit write retry. Employee Cookies and business
    fixture tokens do not belong to the same authentication protocol.
    """

    def __init__(self, server: str) -> None:
        """Validate the platform public origin and create an in-memory-only CookieJar; paths, usernames.

        Query parameters are all rejected, ensuring the Origin and subsequent requests always use the same authorization
        target.
        """
        parts = urllib.parse.urlsplit(server)
        if (
            parts.scheme not in {"http", "https"}
            or not parts.hostname
            or parts.username is not None
            or parts.password is not None
        ):
            raise ValueError("Server must be an HTTPS origin or loopback HTTP origin")
        if (
            parts.path not in {"", "/"}
            or parts.query
            or parts.fragment
            or (parts.scheme == "http" and parts.hostname not in {"127.0.0.1", "localhost", "::1"})
        ):
            raise ValueError("Server must be an HTTPS origin or loopback HTTP origin")
        self.server = server.rstrip("/")
        self.csrf: str | None = None
        self.client = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), NoRedirect()
        )

    def request(self, method: str, path: str, data: Any = None) -> Any:
        """Send a bounded JSON request and unwrap the real platform envelope; server rejection, oversized responses.

        Or non-JSON all abort directly, forbidding conversion of an HTTP success or unknown response into a successful
        import record.

        Write requests carry the current CSRF, using the new returned value immediately after login. Network exceptions
        include no raw URL, headers, or body, making diagnostics safe to share. Unknown write results are handled by
        re-reading resources and progress, not by blindly resending.
        """
        if not path.startswith("/api/v1/") or "#" in path:
            raise ValueError("Expected a platform API path")
        headers = {"Accept": "application/json", "Origin": self.server}
        if self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(self.server + path, body, headers, method=method)
        try:
            with self.client.open(req, timeout=30) as response:
                raw = response.read(2 * 1024 * 1024 + 1)
                if len(raw) > 2 * 1024 * 1024:
                    raise RuntimeError("Platform response exceeded limit")
                envelope = json.loads(raw)
        except urllib.error.HTTPError as exc:
            code = "HTTP_ERROR"
            try:
                candidate = json.loads(exc.read(65536)).get("code", "")
                if isinstance(candidate, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,79}", candidate):
                    code = candidate
            except (ValueError, AttributeError):
                pass
            finally:
                exc.close()
            raise RuntimeError(f"Platform request failed: HTTP {exc.code} {code}") from None
        except (urllib.error.URLError, TimeoutError):
            raise RuntimeError(
                "Platform connection failed; write acceptance may be unknown"
            ) from None
        if not isinstance(envelope, dict) or "data" not in envelope:
            raise RuntimeError("Invalid platform response envelope")
        result = envelope["data"]
        if isinstance(result, dict) and "csrfToken" in result:
            self.csrf = result["csrfToken"]
        return result

    def login(self, email: str, password: str) -> Any:
        """First read the installation state to obtain a real anti-forgery Cookie, then submit employee authentication.

        This tool does not automatically initialize the platform or elevate user permissions, and administrator and
        environment management permissions are still determined by the existing platform service.
        """
        setup = self.request("GET", "/api/v1/setup")
        if not setup["initialized"]:
            raise RuntimeError("Initialize VeriQ through the setup UI first")
        return self.request("POST", "/api/v1/auth/login", {"email": email, "password": password})

    def items(self, path: str) -> Iterator[dict[str, Any]]:
        """The command-line example reads the public inventory page by page according to the total pages returned by.

        The server, preserving the original query conditions and supporting resuming from a specified page without
        computing local filter results.
        """
        parts = urllib.parse.urlsplit(path)
        query = dict(urllib.parse.parse_qsl(parts.query))
        number = int(query.get("page", "1"))
        while True:
            query["page"] = str(number)
            page = self.request("GET", parts.path + "?" + urllib.parse.urlencode(query))
            yield from page["items"]
            if number >= page["totalPages"]:
                return
            number += 1
