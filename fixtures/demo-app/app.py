"""The VeriQ controlled example demonstrates the complete lifecycle through real business authentication.

SQLite transactions, and independent fixture identities; data is written only to explicitly configured private paths,
and connecting to a production business database is forbidden.

The example reuses the control service's existing Uvicorn and Django HTTP response components. Tokens are injected from
the external environment, and fixture preparation and business writes use different identities. TTL compensation is
performed by external calls to the maintenance interface; the process starts no internal timers.
"""

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager
import hashlib
import hmac
from http import HTTPStatus
from http.cookies import SimpleCookie
import json
import os
import secrets
import sqlite3
import stat
import time
from pathlib import Path
from socket import socket
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from httpx import Headers
from uvicorn import Config, Server


class HttpResponse(Headers):
    """Minimal ASGI response for the isolated employee demo."""

    def __init__(self, *, status=200, content_type="text/html; charset=UTF-8", charset="utf-8"):
        super().__init__({"Content-Type": content_type})
        self.status_code = status
        self.charset = charset
        self.cookies = SimpleCookie()
        self.content = b""

    def set_cookie(self, name, value="", *, path="/", secure, httponly, samesite, max_age=None):
        self.cookies[name] = value
        cookie = self.cookies[name]
        cookie["path"] = path
        cookie["secure"] = secure
        cookie["httponly"] = httponly
        cookie["samesite"] = samesite
        if max_age is not None:
            cookie["max-age"] = max_age


_SSO_STATE_COOKIE = "__Host-veriq_sso_state"
_SSO_SESSION_COOKIE = "__Host-veriq_sso_session"
_SSO_ATTEMPT_TTL = 60
_SSO_SESSION_TTL = 1800
_SSO_RECORD_LIMIT = 1024
_SSO_PASSWORD_HASHER = PasswordHasher()
_MISSING = object()


class HTTPError(Exception):
    """Routes the fixed HTTP status carried by a demo-business rejection to the same response boundary.

    Test request parameters and credentials never enter the error body or access logs.
    """

    def __init__(self, status):
        super().__init__(status)
        self.status = status


class DemoRequest:
    """Reads the independent origin, raw body, and header fields of a real ASGI request.

    Preserving duplicate-parameter checks and per-site cookie scopes for the demo business.
    """

    def __init__(self, scope, body):
        self.headers = Headers(scope["headers"])
        self.path = scope["raw_path"].decode("ascii")
        self.method = scope["method"]
        self.scheme = scope["scheme"]
        self.origin = f"{self.scheme}://{self.headers.get('host', '')}"
        self.body = body
        self.query = parse_qs(
            scope["query_string"].decode(), keep_blank_values=True, errors="strict"
        )
        self.cookies = SimpleCookie()
        for header in self.headers.get_list("Cookie"):
            self.cookies.load(header)

    def form(self):
        """Sign-in reads only the form format and raw field list submitted by the browser.

        The caller continues to independently check for missing fields, unknown fields, and duplicate parameters.
        """
        media = self.headers.get("Content-Type", "").split(";", maxsplit=1)[0].strip().lower()
        if media != "application/x-www-form-urlencoded":
            return {}
        return parse_qs(self.body.decode(), keep_blank_values=True, errors="strict")


class DemoEndpoint:
    """Creates an exclusive response for each demo request and, at the end, hands over the response headers.

    Independent cookies in their original order; business methods retain their existing permissions and transactions.
    """

    def __init__(self, request, settings, options):
        self.request, self.settings = request, settings
        self.response = HttpResponse(content_type="text/html; charset=UTF-8", charset="utf-8")
        self.set_default_headers()
        self.initialize(**options)

    def initialize(self):
        """After instantiation, the ordinary business handler stores this case's storage and tokens.

        The identity site reads its own lifecycle records only from the instance application configuration.
        """

    def prepare(self):
        """The default demo business site allows the configured listening origins.

        Login-related subclasses re-check the site scheme and exact host name before dispatching actions.
        """

    def set_default_headers(self):
        """The demo business handler attaches private cache and content-type constraints.

        The independent identity site sets its own response constraints after validating the origin.
        """

    def set_header(self, name, value):
        self.response[name] = value

    def finish(self, content):
        if isinstance(content, dict):
            self.set_header("Content-Type", "application/json; charset=UTF-8")
            content = json.dumps(content).replace("</", "<\\/")
        self.response.content = content.encode(self.response.charset) if isinstance(content, str) else content

    def get_query_arguments(self, name):
        return [value.strip() for value in self.request.query.get(name, [])]

    def get_query_argument(self, name, default=_MISSING):
        values = self.get_query_arguments(name)
        if values:
            return values[-1]
        if default is _MISSING:
            raise HTTPError(400)
        return default

    def get_cookie(self, name):
        value = self.request.cookies.get(name)
        return value.value if value is not None else None

    def redirect(self, location, status=302):
        self.response.status_code = status
        self.set_header("Location", location)

    def write_error(self, status):
        phrase = HTTPStatus(status).phrase
        self.finish(
            f"<html><title>{status}: {phrase}</title><body>{status}: {phrase}</body></html>"
        )


class DemoApplication:
    """Isolates requests and responses with real ASGI messages; only bodies that are complete.

    Within the limit enter the example, and per-site routing rejects other paths outright.
    """

    def __init__(
        self, handler, *, options=None, paths=None, max_body=100 * 1024 * 1024, **settings
    ):
        self.handler = handler
        self.options = options or {}
        self.paths = paths
        self.max_body = max_body
        self.settings = settings

    async def __call__(self, scope, receive, send):
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body.extend(message.get("body", b""))
            if len(body) > self.max_body:
                response = HttpResponse(status=413, charset="utf-8")
                break
            if not message.get("more_body"):
                response = await self.handle(scope, bytes(body))
                break
        headers = [
            (name.lower().encode("ascii"), value.encode("latin-1"))
            for name, value in response.items()
        ]
        headers.extend(
            (b"set-cookie", cookie.OutputString().encode("latin-1"))
            for cookie in response.cookies.values()
        )
        await send(
            {"type": "http.response.start", "status": response.status_code, "headers": headers}
        )
        await send({"type": "http.response.body", "body": response.content})

    async def handle(self, scope, body):
        try:
            request = DemoRequest(scope, body)
        except UnicodeDecodeError:
            return HttpResponse(status=400, charset="utf-8")
        if self.paths is not None and request.path not in self.paths:
            return HttpResponse(status=404, charset="utf-8")
        endpoint = self.handler(request, self.settings, self.options)
        try:
            method = request.method.lower()
            action = (
                getattr(endpoint, method, None) if method in {"get", "post", "delete"} else None
            )
            if action is None:
                raise HTTPError(405)
            endpoint.prepare()
            await action(*(self.paths[request.path] if self.paths is not None else ()))
        except (HTTPError, UnicodeDecodeError) as error:
            status = error.status if isinstance(error, HTTPError) else 400
            endpoint.response = HttpResponse(
                status=status, content_type="text/html; charset=UTF-8", charset="utf-8"
            )
            endpoint.set_default_headers()
            endpoint.write_error(status)
        return endpoint.response


class DemoServer(Server):
    @contextmanager
    def capture_signals(self):
        """Multiple independent listeners are managed by the same demo process; the listeners share the scheduling loop.

        The outer command remains responsible for handling terminal signals or ending the process.
        """
        yield


def bind_listener(port=0, address="127.0.0.1"):
    """Claims the listening address for this demo first.

    Both SSO ends can record the full HTTPS origins with the already bound real ports before the servers start.
    """
    listener = socket()
    try:
        listener.bind((address, port))
    except OSError:
        listener.close()
        raise
    return listener


@asynccontextmanager
async def listen(app, listener, *, tls=None):
    """Starts the Uvicorn sockets owned by this demo and waits for the kernel to accept connections.

    On exit it closes the listeners and in-flight requests, and access logs never record callback parameters.
    """
    with listener:
        cert, key = tls if tls is not None else (None, None)
        server = DemoServer(
            Config(
                app,
                lifespan="off",
                ws="none",
                access_log=False,
                log_config=None,
                proxy_headers=False,
                ssl_certfile=cert,
                ssl_keyfile=key,
            )
        )
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("Demo HTTP listener did not start")
                    await asyncio.sleep(0.01)
            yield
        finally:
            server.should_exit = True
            await task


def _loopback_https_origin(origin):
    parts = urlsplit(origin)
    host = parts.hostname
    if not host or (host not in {"localhost", "127.0.0.1"} and not host.endswith(".localhost")):
        raise ValueError("Only loopback site names are allowed")
    if not parts.port or origin != f"https://{host}:{parts.port}":
        raise ValueError("Expected a canonical loopback HTTPS origin with explicit port")
    return parts


class DemoSso:
    """Uses in-process one-time records to associate the browser that initiated a local application with the identity.

    Site's authorization; the two sites do not share sign-in cookies or browser configuration.

    Site origins are fixed only at startup, and the callback location is generated from the business-site configuration;
    sign-in form input can only prove this example's synthetic test identity. Time and capacity limits apply to each
    kind of temporary record, and no session is restored after the instance exits.
    """

    def __init__(self, app_origin, idp_origin, username, password, clock=None):
        """Initializes the two real loopback origins and the dedicated synthetic account.

        Keeping a password hash instead of the plaintext password and using the established verification implementation
        for later comparisons.
        """
        app = _loopback_https_origin(app_origin)
        idp = _loopback_https_origin(idp_origin)
        if app.hostname == idp.hostname or app.port == idp.port:
            raise ValueError("Application and IdP require distinct loopback hosts and ports")
        if not 1 <= len(username) <= 120 or not 24 <= len(password) <= 256:
            raise ValueError("Expected a dedicated synthetic login and a strong password")
        self.app_origin = app_origin
        self.idp_origin = idp_origin
        self.username = username
        self.password_hash = _SSO_PASSWORD_HASHER.hash(password)
        self.clock = clock if clock is not None else time.monotonic
        self.attempts = {}
        self.sessions = {}

    def _reserve(self, records):
        for token, record in tuple(records.items()):
            if record[0] <= self.clock():
                del records[token]
        if len(records) >= _SSO_RECORD_LIMIT:
            raise HTTPError(503)

    def start(self):
        """Allocates an unpredictable state for the current business entry.

        The initiation marker the browser receives can only be found in this instance's corresponding short-lived record
        next time.
        """
        self._reserve(self.attempts)
        state = secrets.token_urlsafe(32)
        self.attempts[state] = (self.clock() + _SSO_ATTEMPT_TTL, None)
        return state

    def pending(self, state):
        """Only a state that has not issued an authorization code.

        Is still within its lifetime may enter the sign-in form; expired attempts or already submitted forms must be
        initiated again.
        """
        record = self.attempts.get(state)
        if record is None or record[0] <= self.clock() or record[1] is not None:
            raise HTTPError(403)
        return record[0]

    def authorize(self, state, username, password):
        """The identity site issues a callback code only when the form is still pending.

        The account credentials verify; each business-entry state receives at most one authorization code.
        """
        expires = self.pending(state)
        if username != self.username or not 1 <= len(password) <= 256:
            raise HTTPError(401)
        try:
            _SSO_PASSWORD_HASHER.verify(self.password_hash, password)
        except VerificationError:
            raise HTTPError(401) from None
        code = secrets.token_urlsafe(32)
        self.attempts[state] = (expires, code)
        return code

    def finish(self, state, code, browser_state):
        """The business callback verifies the initiating cookie, the one-time code, and the time limit together.

        No session is established before success, and erroneous submissions from other browsers do not consume the
        record.
        """
        record = self.attempts.get(state)
        if (
            state != browser_state
            or record is None
            or record[0] <= self.clock()
            or record[1] != code
        ):
            raise HTTPError(403)
        self._reserve(self.sessions)
        del self.attempts[state]
        session = secrets.token_urlsafe(32)
        self.sessions[session] = (self.clock() + _SSO_SESSION_TTL,)
        return session

    def session_active(self, session):
        """Only a business cookie issued by this instance.

        Still within its validity period is treated as an ordinary employee identity; application APIs neither read nor
        depend on identity-site cookies.
        """
        record = self.sessions.get(session)
        return record is not None and record[0] > self.clock()


class DemoIdpHandler(DemoEndpoint):
    """The independent identity site renders only a single same-page sign-in form and a fixed submission endpoint.

    The callback address comes from the business-instance configuration and never from a browser-supplied target.
    """

    @property
    def sso(self):
        """Reads the short-lived records of the same instance from the application configuration.

        The identity-site handler holds no employee database and cannot directly establish the application's browser
        session.
        """
        return self.settings["sso"]

    def prepare(self):
        """Checks that the request reached the registered identity-site HTTPS origin before reading the form.

        Rejecting mismatched host names or schemes from the identity-site handling path.
        """
        if self.request.origin != self.sso.idp_origin:
            raise HTTPError(403)
        self.set_header("Cache-Control", "no-store")
        self.set_header("Referrer-Policy", "same-origin")

    async def get(self, path):
        """The sign-in page accepts only a single pending sign-in state registered by the server.

        After validation it embeds a random state token to associate the subsequently submitted credentials.
        """
        if path != "sign-in":
            raise HTTPError(405)
        states = self.get_query_arguments("state")
        if len(states) != 1:
            raise HTTPError(400)
        state = states[0]
        self.sso.pending(state)
        self.set_header("Content-Type", "text/html; charset=utf-8")
        self.finish(
            "<!doctype html><html lang='en'><title>Employee demo identity</title>"
            "<h1>Employee demo sign in</h1><form method='post' action='/sso/login'>"
            f"<input type='hidden' name='state' value='{state}'>"
            "<label>Username <input name='username' autocomplete='username' required></label>"
            "<label>Password <input name='password' type='password' autocomplete='current-password' required></label>"
            "<button type='submit'>Sign in</button></form></html>"
        )

    async def post(self, path):
        """Rejects other origins or duplicate form fields; after verifying the synthetic credentials.

        It redirects the browser to the fixed business callback address instead of resubmitting the sign-in body.
        """
        if path != "login":
            raise HTTPError(405)
        if self.request.headers.get("Origin") != self.sso.idp_origin:
            raise HTTPError(403)
        arguments = self.request.form()
        if set(arguments) != {"state", "username", "password"} or any(
            len(values) != 1 for values in arguments.values()
        ):
            raise HTTPError(400)
        state, username, password = (
            arguments[key][0].strip() for key in ("state", "username", "password")
        )
        code = self.sso.authorize(state, username, password)
        self.redirect(
            self.sso.app_origin + "/sso/callback?" + urlencode({"state": state, "code": code}),
            status=303,
        )


class Store:
    def __init__(self, path):
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS fixtures (
          fixture_id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, namespace TEXT UNIQUE NOT NULL,
          request_hash TEXT NOT NULL, cleanup_token TEXT NOT NULL, state TEXT NOT NULL,
          expires REAL NOT NULL, variables TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS employees (
          id TEXT PRIMARY KEY, namespace TEXT NOT NULL, name TEXT NOT NULL);
        """)

    def prepare(self, data):
        digest = hashlib.sha256(
            json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        row = self.db.execute(
            "SELECT * FROM fixtures WHERE key=?", (data["idempotencyKey"],)
        ).fetchone()
        if row:
            if (
                row["request_hash"] != digest
                or row["state"] != "OPEN"
                or row["expires"] <= time.time()
            ):
                raise HTTPError(409)
            return self.context(row)
        fixture_id = str(uuid4())
        variables = {"code": "employee-" + fixture_id}
        try:
            self.db.execute(
                "INSERT INTO fixtures VALUES(?,?,?,?,?,?,?,?)",
                (
                    fixture_id,
                    data["idempotencyKey"],
                    data["namespace"],
                    digest,
                    secrets.token_urlsafe(32),
                    "OPEN",
                    time.time() + data["ttlSeconds"],
                    json.dumps(variables),
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPError(409) from None
        return self.context(
            self.db.execute("SELECT * FROM fixtures WHERE fixture_id=?", (fixture_id,)).fetchone()
        )

    @staticmethod
    def context(row):
        return {
            "fixtureId": row["fixture_id"],
            "namespace": row["namespace"],
            "cleanupToken": row["cleanup_token"],
            "variables": json.loads(row["variables"]),
        }

    def cleanup(self, key, namespace, token=None):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            row = self.db.execute(
                "SELECT * FROM fixtures WHERE key=? AND namespace=?", (key, namespace)
            ).fetchone()
            if row is None:
                # Cleanup first writes a closed tombstone to stop preparation requests that have not yet arrived from
                # reopening this namespace; a database unique constraint also prevents other idempotency keys from
                # claiming ownership of the existing namespace, and a failure does not commit the transaction.
                self.db.execute(
                    "INSERT INTO fixtures VALUES(?,?,?,?,?,?,?,?)",
                    (str(uuid4()), key, namespace, "closed", "", "CLOSED", time.time(), "{}"),
                )
                result = {"status": "ALREADY_CLEANED"}
            else:
                if token is not None and not hmac.compare_digest(str(token), row["cleanup_token"]):
                    raise HTTPError(403)
                self.db.execute("UPDATE fixtures SET state='CLOSED' WHERE key=?", (key,))
                self.db.execute("DELETE FROM employees WHERE namespace=?", (namespace,))
                result = {
                    "status": "ALREADY_CLEANED" if row["state"] == "CLOSED" else "CLEANED",
                    "fixtureId": row["fixture_id"],
                }
            self.db.execute("COMMIT")
            return result
        except BaseException:
            self.db.execute("ROLLBACK")
            raise

    def create_employee(self, namespace, name):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            row = self.db.execute(
                "SELECT state,expires FROM fixtures WHERE namespace=?", (namespace,)
            ).fetchone()
            if row is None or row["state"] != "OPEN" or row["expires"] <= time.time():
                raise HTTPError(409)
            employee_id = str(uuid4())
            self.db.execute("INSERT INTO employees VALUES(?,?,?)", (employee_id, namespace, name))
            self.db.execute("COMMIT")
            return {"id": employee_id, "status": "CREATED"}
        except BaseException:
            self.db.execute("ROLLBACK")
            raise

    def namespace_for_code(self, code):
        """Resolves the stable business code publicly emitted by the fixture into the real namespace.

        Keeping the existing strict output schema containing only code and letting the importable DSL avoid assuming the
        runtime has hidden variables. This query does not return cleanupToken.

        Closed namespaces are still rejected by the in-transaction write checks.
        """
        if not isinstance(code, str) or not code:
            raise HTTPError(400)
        rows = self.db.execute("SELECT namespace,variables FROM fixtures").fetchall()
        for row in rows:
            if json.loads(row["variables"]).get("code") == code:
                return row["namespace"]
        raise HTTPError(404)


class Handler(DemoEndpoint):
    def initialize(
        self, store, business_token, fixture_token, maintenance_token, build_sha="development"
    ):
        self.store = store
        self.tokens = {
            "editor": business_token,
            "fixture-service": fixture_token,
            "maintenance": maintenance_token,
        }
        self.build_sha = build_sha
        self.set_header("X-Request-Id", str(uuid4()))
        self.set_header("X-Build-Sha", build_sha)

    def set_default_headers(self):
        self.set_header("Cache-Control", "no-store")
        self.set_header("X-Content-Type-Options", "nosniff")

    def identity(self):
        token = self.request.headers.get("Authorization", "").removeprefix("Bearer ")
        cookie = self.get_cookie("demo_session")
        for identity, expected in self.tokens.items():
            if token and hmac.compare_digest(token, expected):
                return identity
            if cookie and hmac.compare_digest(
                cookie, hashlib.sha256(expected.encode()).hexdigest()
            ):
                return identity
        raise HTTPError(401)

    def require(self, expected):
        if self.identity() != expected:
            raise HTTPError(403)

    def body(self):
        try:
            value = json.loads(self.request.body)
            if not isinstance(value, dict):
                raise ValueError()
            return value
        except (ValueError, TypeError):
            raise HTTPError(400) from None

    def write_error(self, status_code):
        self.finish(
            {
                "code": {
                    409: "NAMESPACE_CLOSED_OR_CONFLICT",
                    403: "FORBIDDEN",
                    401: "UNAUTHORIZED",
                }.get(status_code, "INVALID_REQUEST")
            }
        )

    async def validate_employee(self, name):
        """Performs the normal type and length validation on the business name before writing.

        A subclass may block requests for controlled race tests, but the actual commit must re-check the namespace in
        the same transaction and must not bypass the cleanup fence using an earlier validation result.
        """
        if not isinstance(name, str) or not 1 <= len(name) <= 160:
            raise HTTPError(400)

    async def get(self):
        path = self.request.path
        if path == "/":
            self.set_header("Content-Type", "text/html")
            self.finish(Path(__file__).with_name("index.html").read_text(encoding="utf-8"))
        elif path == "/demo.js":
            self.set_header("Content-Type", "application/javascript; charset=utf-8")
            self.finish(Path(__file__).with_name("demo.js").read_text(encoding="utf-8"))
        elif path == "/build-info":
            self.finish({"buildSha": self.build_sha})
        elif path == "/openapi.json":
            self.finish(
                json.loads(Path(__file__).with_name("openapi.json").read_text(encoding="utf-8"))
            )
        elif path == "/me":
            self.finish({"id": self.identity()})
        elif path == "/query":
            self.require("fixture-service")
            row = self.store.db.execute(
                "SELECT * FROM fixtures WHERE key=?", (self.get_query_argument("idempotencyKey"),)
            ).fetchone()
            if not row:
                raise HTTPError(404)
            self.finish(
                {
                    "fixtureId": row["fixture_id"],
                    "namespace": row["namespace"],
                    "state": row["state"],
                }
            )
        elif path == "/employees":
            self.require("editor")
            namespace = self.get_query_argument("namespace", None)
            if namespace is not None and self.get_query_argument("code", None) is not None:
                raise HTTPError(400)
            if namespace is not None and not namespace:
                raise HTTPError(400)
            if namespace is None:
                namespace = self.store.namespace_for_code(self.get_query_argument("code"))
            rows = self.store.db.execute(
                "SELECT id,name FROM employees WHERE namespace=?",
                (namespace,),
            ).fetchall()
            self.finish({"items": [dict(r) for r in rows]})
        else:
            raise HTTPError(404)

    async def post(self):
        data = self.body()
        path = self.request.path
        if path == "/login":
            token = data.get("token", "")
            if set(data) != {"token"}:
                raise HTTPError(400)
            if not isinstance(token, str) or token not in self.tokens.values():
                raise HTTPError(401)
            self.response.set_cookie(
                "demo_session",
                hashlib.sha256(token.encode()).hexdigest(),
                httponly=True,
                samesite="Strict",
                secure=self.request.scheme == "https",
            )
            self.finish({"status": "AUTHENTICATED"})
        elif path in {"/prepare", "/cleanup"}:
            self.require("fixture-service")
            allowed = {"workspaceId", "caseExecutionId", "attemptNo", "namespace", "idempotencyKey"}
            allowed |= {"input", "ttlSeconds"} if path == "/prepare" else {"cleanupToken"}
            if set(data) - allowed:
                raise HTTPError(400)
            if any(
                not isinstance(data.get(k), str) or not data[k]
                for k in ["workspaceId", "caseExecutionId", "namespace", "idempotencyKey"]
            ):
                raise HTTPError(400)
            expected = f"{data['workspaceId']}:{data['caseExecutionId']}:{data.get('attemptNo')}"
            if (
                data["idempotencyKey"] != expected
                or type(data.get("attemptNo")) is not int
                or data.get("attemptNo") not in (1, 2)
            ):
                raise HTTPError(400)
            if path == "/prepare":
                if (
                    not isinstance(data.get("input"), dict)
                    or set(data["input"]) != {"name"}
                    or not isinstance(data["input"]["name"], str)
                    or not data["input"]["name"]
                    or type(data.get("ttlSeconds")) is not int
                    or not 1 <= data["ttlSeconds"] <= 604800
                ):
                    raise HTTPError(400)
                self.finish(self.store.prepare(data))
            else:
                if "cleanupToken" in data and (
                    not isinstance(data["cleanupToken"], str) or not data["cleanupToken"]
                ):
                    raise HTTPError(400)
                self.finish(
                    self.store.cleanup(
                        data["idempotencyKey"], data["namespace"], data.get("cleanupToken")
                    )
                )
        elif path == "/employees":
            self.require("editor")
            if set(data) - {"namespace", "code", "name"} or ("namespace" in data) == (
                "code" in data
            ):
                raise HTTPError(400)
            await self.validate_employee(data.get("name"))
            namespace = data.get("namespace")
            if "namespace" in data and (not isinstance(namespace, str) or not namespace):
                raise HTTPError(400)
            if namespace is not None and data.get("code") is not None:
                raise HTTPError(400)
            if namespace is None:
                namespace = self.store.namespace_for_code(data.get("code"))
            self.finish(self.store.create_employee(namespace, data["name"]))
        elif path == "/maintenance":
            self.require("maintenance")
            if set(data) - {"limit"}:
                raise HTTPError(400)
            limit = data.get("limit", 100)
            if type(limit) is not int or not 1 <= limit <= 100:
                raise HTTPError(400)
            rows = self.store.db.execute(
                "SELECT key,namespace FROM fixtures WHERE state='OPEN' AND expires<=? ORDER BY expires LIMIT ?",
                (time.time(), limit + 1),
            ).fetchall()
            for row in rows[:limit]:
                self.store.cleanup(row["key"], row["namespace"])
            self.finish({"processed": min(limit, len(rows)), "hasMore": len(rows) > limit})
        else:
            raise HTTPError(404)

    async def delete(self):
        if self.request.path != "/cleanup":
            raise HTTPError(405)
        await self.post()


class SsoEmployeeHandler(Handler):
    """Protects only the explicitly enabled business site's page entry and callback handling; employee interfaces.

    Isolated fixtures continue to use the existing transaction and role-permission rules.
    """

    @property
    def sso(self):
        """Extracts this instance's short-lived authorization records from the current business-site application.

        Configuration; independent HTTP fixtures and the default employee site do not share this registry.
        """
        return self.settings["sso"]

    def prepare(self):
        """The business site checks the HTTPS origin before any identity or business operation.

        Rejecting mismatched host names and schemes received on the same listening port.
        """
        if self.request.origin != self.sso.app_origin:
            raise HTTPError(403)

    def identity(self):
        """Maps a valid business-site session to the existing ordinary employee role; fixture.

        Maintenance identities are still determined separately by the original credential authorization rules.
        """
        if self.sso.session_active(self.get_cookie(_SSO_SESSION_COOKIE)):
            return "editor"
        return super().identity()

    async def get(self):
        """An unauthenticated business-page request starts a new sign-in round trip; the callback.

        Normal business routes are handled separately, and the independent identity interface still returns 401.
        """
        path = self.request.path
        if path == "/sso/callback":
            self._sso_callback()
        elif path == "/" and not self.sso.session_active(self.get_cookie(_SSO_SESSION_COOKIE)):
            self._start_sso()
        else:
            await super().get()

    def _start_sso(self):
        # The entry point accepts only the current business origin and sets a secure cookie with no domain attribute;
        # the browser does not send the business state cookie when it goes to the identity site.
        state = self.sso.start()
        self.response.set_cookie(
            _SSO_STATE_COOKIE, state, path="/", secure=True, httponly=True, samesite="Lax"
        )
        self.redirect(self.sso.idp_origin + "/sso/sign-in?" + urlencode({"state": state}))

    def _sso_callback(self):
        # Immediately after the callback completes, redirect to the business page without authorization parameters;
        # the success response issues only a short-lived session cookie exclusive to this business origin.
        self.set_header("Referrer-Policy", "no-referrer")
        states = self.get_query_arguments("state")
        codes = self.get_query_arguments("code")
        if len(states) != 1 or len(codes) != 1:
            raise HTTPError(400)
        session = self.sso.finish(states[0], codes[0], self.get_cookie(_SSO_STATE_COOKIE))
        self.response.set_cookie(
            _SSO_STATE_COOKIE, path="/", max_age=0, secure=True, httponly=True, samesite="Lax"
        )
        self.response.set_cookie(
            _SSO_SESSION_COOKIE, session, path="/", secure=True, httponly=True, samesite="Lax"
        )
        self.redirect("/", status=303)


def application(
    store,
    business_token,
    fixture_token,
    maintenance_token,
    handler=Handler,
    build_sha="development",
    *,
    paths=None,
    **settings,
):
    if len({business_token, fixture_token, maintenance_token}) != 3 or any(
        len(t) < 24 for t in [business_token, fixture_token, maintenance_token]
    ):
        raise ValueError("Three distinct strong tokens are required")
    return DemoApplication(
        handler,
        options={
            "store": store,
            "business_token": business_token,
            "fixture_token": fixture_token,
            "maintenance_token": maintenance_token,
            "build_sha": build_sha,
        },
        paths=paths,
        **settings,
    )


def sso_applications(store, tokens, sso, *, build_sha="development"):
    """Creates two separately listening applications, the employee business site and the test identity site.

    Independent fixtures still use the original tokens and interfaces, and the two applications share only the current
    controlled authorization records.
    """
    business = application(store, *tokens, handler=SsoEmployeeHandler, build_sha=build_sha, sso=sso)
    idp = DemoApplication(
        DemoIdpHandler,
        paths={"/sso/sign-in": ("sign-in",), "/sso/login": ("login",)},
        max_body=8192,
        sso=sso,
    )
    return business, idp


async def _listen_sso(stack, store, tokens, build_sha):
    app_origin = os.environ["VERIQ_DEMO_SSO_APP_ORIGIN"]
    idp_origin = os.environ["VERIQ_DEMO_SSO_IDP_ORIGIN"]
    cert = os.environ["VERIQ_DEMO_SSO_CERT"]
    key = os.environ["VERIQ_DEMO_SSO_KEY"]
    # Loopback bindings for local SSO are fixed inside the launcher; the two ports are read from their respective HTTPS
    # origins, and certificates can be configured per independent site.
    idp_files = (
        os.environ.get("VERIQ_DEMO_SSO_IDP_CERT", cert),
        os.environ.get("VERIQ_DEMO_SSO_IDP_KEY", key),
    )
    password = os.environ["VERIQ_DEMO_SSO_PASSWORD"]
    if password in tokens:
        raise ValueError("SSO password must differ from every demo API token")
    sso = DemoSso(app_origin, idp_origin, os.environ["VERIQ_DEMO_SSO_USERNAME"], password)
    business, idp = sso_applications(store, tokens, sso, build_sha=build_sha)
    await stack.enter_async_context(
        listen(business, bind_listener(urlsplit(app_origin).port), tls=(cert, key))
    )
    await stack.enter_async_context(
        listen(idp, bind_listener(urlsplit(idp_origin).port), tls=idp_files)
    )
    if fixture_port := os.environ.get("VERIQ_DEMO_SSO_FIXTURE_PORT"):
        # Only local isolated acceptance may additionally bind an independent HTTP fixture origin; this listener does
        # not run the identity site and provides neither employee pages nor employee data interfaces.
        fixture = application(
            store,
            *tokens,
            build_sha=build_sha,
            paths={
                "/" + name: ()
                for name in ("me", "prepare", "query", "cleanup", "maintenance", "build-info")
            },
        )
        await stack.enter_async_context(listen(fixture, bind_listener(int(fixture_port))))


async def main():
    """The example service uses only the private data paths explicitly configured by the operator.

    Reads independent tokens from the secret environment, refusing symbolic links or public files before startup;
    network listeners are explicitly configured and it never automatically connects to a real production business
    system.
    """
    database = Path(os.environ["VERIQ_DEMO_DATABASE"]).absolute()
    if database.parent.stat().st_mode & 0o022:
        raise ValueError("Database directory must not be writable by group or others")
    if database.exists() or database.is_symlink():
        info = database.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise ValueError("Database must be a private regular file")
    os.umask(0o077)
    store = Store(database)
    tokens = (
        os.environ["VERIQ_DEMO_BUSINESS_TOKEN"],
        os.environ["VERIQ_DEMO_FIXTURE_TOKEN"],
        os.environ["VERIQ_DEMO_MAINTENANCE_TOKEN"],
    )
    build_sha = os.environ.get("VERIQ_DEMO_BUILD_SHA", "development")
    async with AsyncExitStack() as stack:
        stack.callback(store.db.close)
        if any(name.startswith("VERIQ_DEMO_SSO_") for name in os.environ):
            await _listen_sso(stack, store, tokens, build_sha)
        else:
            app = application(store, *tokens, build_sha=build_sha)
            listener = bind_listener(
                int(os.environ.get("VERIQ_DEMO_PORT", "8090")),
                os.environ.get("VERIQ_DEMO_BIND", "127.0.0.1"),
            )
            await stack.enter_async_context(listen(app, listener))
        await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main())
