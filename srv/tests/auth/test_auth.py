"""Use independent browser sessions and the real service to verify the conditions for first installation.

Administrator disabling, password reset, and online session invalidation.
"""

import asyncio
import hashlib
import json
import shutil
from datetime import datetime, timedelta, timezone
from ipaddress import ip_address
from pathlib import Path

import httpx
from employee_fixture import client as employee_browser
from employee_fixture import login as login, setup as setup
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from django.db import connections

from srv import __version__
from control_fixture import bind_loopback_sockets, listen_control
from srv.accounts.models import EmployeePasswordRow, ResetTokenRow, SessionRow
from srv.core.clock import now
from srv.core.token_digest import digest
from srv.config.settings import Settings
from srv.core.validation import validate_api
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.schema_integrity import installed_heads, packaged_heads


async def _issue_reset_as_other_admin(browser, user_id):
    """Use a second administrator to issue a reset link for the account under test."""
    email = "backup-admin@example.test"
    backup = await browser.post(
        "/api/v1/admin/users",
        json={
            "email": email,
            "displayName": "Backup administrator",
            "password": "Long password 123!",
            "systemAdmin": True,
        },
    )
    assert backup.status_code == 201
    async with employee_browser(browser, email) as other:
        reset = await other.post(f"/api/v1/admin/users/{user_id}/reset-link", json={})
    assert reset.status_code == 200, reset.text
    return reset.json()["data"]["url"]


async def test_setup_guard_and_session_security(site):
    """Have two setup requests compete for the same administrator slot, verifying the post-login session.

    Anti-forgery token take effect and log out as the interface requires.
    """
    c, db = site
    bad = await c.post(
        "/api/v1/setup",
        json={
            "installationSecret": "wrong",
            "email": "a@example.com",
            "displayName": "A",
            "password": "Long password 123!",
        },
    )
    assert bad.status_code == 403

    results = await asyncio.gather(setup(c), setup(c))
    assert sorted(r.status_code for r in results) == [201, 409]
    user = await EmployeePasswordRow.objects.using(orm_alias(db.settings)).aget()
    assert user.password_hash.startswith("$argon2id$")
    assert "Long password" not in user.password_hash
    wrong = await login(c, password="bad")
    absent = await login(c, email="missing@example.com")
    assert wrong.status_code == absent.status_code == 401
    assert wrong.json()["message"] == absent.json()["message"]
    r = await login(c)
    assert r.status_code == 200

    validate_api("SessionDTO", r.json()["data"])
    assert (
        "HttpOnly" in r.headers["set-cookie"]
        and "SameSite=Strict" in r.headers["set-cookie"]
    )
    token = c.headers.pop("X-CSRF-Token")
    assert (await c.post("/api/v1/auth/logout", json={})).status_code == 403
    c.headers["X-CSRF-Token"] = token
    assert (await c.post("/api/v1/auth/logout", json={})).status_code == 200
    assert (await c.get("/api/v1/auth/session")).status_code == 401


async def test_native_setup_and_auth_use_published_transactions(site):
    """Verify authorization and Cookie contracts through real setup, session, and reset endpoints."""
    from urllib.parse import parse_qs, urlsplit

    c, _ = site
    assert (await c.get("/api/v1/setup")).json()["data"]["initialized"] is False
    assert (await c.get("/api/v1/auth/oauth/config")).status_code == 503
    assert (await setup(c)).status_code == 201
    assert (await login(c, password="invalid")).json()["code"] == "INVALID_CREDENTIALS"
    signed_in = await login(c)
    assert signed_in.status_code == 200, signed_in.text
    account = (await c.get("/api/v1/auth/session")).json()["data"]["user"]
    assert account["email"] == "admin@example.com"
    assert (
        await c.post("/api/v1/auth/password-reset", json={"email": "absent@example.com"})
    ).status_code == 200
    reset_url = await _issue_reset_as_other_admin(c, account["id"])
    token = parse_qs(urlsplit(reset_url).fragment)["token"][0]
    password = "Replacement password 123!"
    confirmation = {"token": token, "newPassword": password}
    assert (
        await c.post("/api/v1/auth/password-reset/confirm", json=confirmation)
    ).status_code == 200
    assert (await c.get("/api/v1/auth/session")).status_code == 401
    assert (await c.post("/api/v1/auth/password-reset/confirm", json=confirmation)).json()[
        "code"
    ] == "INVALID_RESET_TOKEN"
    assert (await login(c, password=password)).status_code == 200
    assert (await c.post("/api/v1/auth/logout", json={})).status_code == 200
    assert (await c.get("/api/v1/auth/session")).status_code == 401


async def test_admin_reset_disable_and_last_admin(site):
    """Cover the administrator creating an account and issuing a one-time reset link.

    Verify the database digest, disabled state, and anonymous response.
    """
    c, db = site
    await setup(c)
    await login(c)
    assert (
        await c.patch(
            "/api/v1/admin/users/"
            + (await c.get("/api/v1/auth/session")).json()["data"]["user"]["id"],
            json={"disabled": True},
        )
    ).status_code == 409
    r = await c.post(
        "/api/v1/admin/users",
        json={
            "email": "user@example.com",
            "displayName": "User",
            "password": "Long password 123!",
            "systemAdmin": False,
        },
    )
    assert r.status_code == 201
    uid = r.json()["data"]["id"]
    link = await c.post(f"/api/v1/admin/users/{uid}/reset-link", json={})
    assert link.status_code == 200
    token = link.json()["data"]["url"].split("token=")[1]
    stored = await ResetTokenRow.objects.using(orm_alias(db.settings)).aget()
    assert stored.token_hash == digest(token) and stored.token_hash != token
    assert (
        await c.post(
            "/api/v1/auth/password-reset/confirm",
            json={"token": token, "newPassword": "Changed password 123!"},
        )
    ).status_code == 200
    assert (
        await c.post(
            "/api/v1/auth/password-reset/confirm",
            json={"token": token, "newPassword": "Changed password 123!"},
        )
    ).status_code == 400
    await login(c, "user@example.com", "Changed password 123!")
    assert (await c.get("/api/v1/admin/users")).status_code == 403
    assert (
        await c.post(
            "/api/v1/auth/password-reset", json={"email": "missing@example.com"}
        )
    ).json()["data"] == {}
    assert (
        await c.post("/api/v1/auth/password-reset", json={"email": "user@example.com"})
    ).json()["data"] == {}
    assert (await login(c)).status_code == 200
    disabled = await c.patch(f"/api/v1/admin/users/{uid}", json={"disabled": True})
    assert disabled.status_code == 200, disabled.text
    assert (
        await login(c, "user@example.com", "Changed password 123!")
    ).status_code == 401
    assert (await c.get("/api/v1/unknown")).status_code == 404
    malformed = await c.post(
        "/api/v1/auth/login", content="{", headers={"Content-Type": "application/json"}
    )
    assert malformed.status_code == 400 and set(malformed.json()) == {
        "code",
        "message",
        "details",
        "requestId",
    }


async def test_expiry_revoke_password_origin_and_safe_errors(site):
    """Expire a real session record and log in again, checking public failure results for session revocation.

    Password change, cross-origin writes, and oversized requests.
    """
    c, db = site
    await setup(c)
    await login(c)
    uid = (await c.get("/api/v1/account")).json()["data"]["id"]
    session_cookie = c.cookies.get("veriq_session")
    alias = orm_alias(db.settings)
    await SessionRow.objects.using(alias).aupdate(expires_at=now() - timedelta(seconds=1))
    assert (await c.get("/api/v1/auth/session")).status_code == 401
    response = await login(c)
    stored = await SessionRow.objects.using(alias).aget(
        token_hash=digest(c.cookies.get("veriq_session"))
    )
    assert stored.token_hash != session_cookie
    assert stored.expires_at - stored.created_at == timedelta(days=14)
    cookie = response.cookies.jar
    expires = next(value.expires for value in cookie if value.name == "veriq_session")
    assert expires == int(stored.expires_at.replace(tzinfo=timezone.utc).timestamp())
    assert (
        await c.post(
            "/api/v1/auth/logout",
            json={},
            headers={"Origin": "https://attacker.example"},
        )
    ).status_code == 403
    link = await _issue_reset_as_other_admin(c, uid)
    reset_token = link.split("token=")[1]
    await ResetTokenRow.objects.using(alias).aupdate(expires_at=now() - timedelta(seconds=1))
    assert (
        await c.post(
            "/api/v1/auth/password-reset/confirm",
            json={"token": reset_token, "newPassword": "New password 123!"},
        )
    ).status_code == 400
    assert (
        await c.post(
            "/api/v1/account/password",
            json={"currentPassword": "wrong", "newPassword": "New password 123!"},
        )
    ).status_code == 400
    assert (
        await c.post(
            "/api/v1/account/password",
            json={
                "currentPassword": "Long password 123!",
                "newPassword": "New password 123!",
            },
        )
    ).status_code == 200
    assert (await c.get("/api/v1/auth/session")).status_code == 401
    assert (await login(c)).status_code == 401
    assert (await login(c, password="New password 123!")).status_code == 200
    assert (await c.post("/api/v1/account/sessions/revoke", json={})).status_code == 200
    assert (await c.get("/api/v1/auth/session")).status_code == 401
    # Make the login body just exceed the application-layer limit, verifying the service still returns 413
    # and BODY_TOO_LARGE in the agreed JSON error format.
    oversized = await c.post(
        "/api/v1/auth/login",
        content="x" * 65537,
        headers={"Content-Type": "application/json"},
    )
    assert oversized.status_code == 413 and oversized.json()["code"] == "BODY_TOO_LARGE"


async def test_concurrent_last_admin_and_disabled_session(site):
    """Two independent browsers concurrently disable each other's administrator account.

    Only one succeeds, and the disabled session can no longer read.
    """
    c, db = site
    await setup(c)
    await login(c)
    admin1 = (await c.get("/api/v1/account")).json()["data"]["id"]
    admin2 = (
        await c.post(
            "/api/v1/admin/users",
            json={
                "email": "second@example.com",
                "displayName": "Second",
                "password": "Long password 123!",
                "systemAdmin": True,
            },
        )
    ).json()["data"]["id"]
    async with httpx.AsyncClient(
        base_url=str(c.base_url), headers={"Origin": str(c.base_url).rstrip("/")}
    ) as other:
        state = await other.get("/api/v1/setup")
        other.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
        assert (await login(other, "second@example.com")).status_code == 200
        results = await asyncio.gather(
            c.patch(f"/api/v1/admin/users/{admin2}", json={"disabled": True}),
            other.patch(f"/api/v1/admin/users/{admin1}", json={"disabled": True}),
        )
        assert sorted(r.status_code for r in results) == [200, 401]
        disabled_client = other if results[0].status_code == 200 else c
        assert (await disabled_client.get("/api/v1/auth/session")).status_code == 401
    enabled = EmployeePasswordRow.objects.using(orm_alias(db.settings)).filter(
        system_admin=True, disabled=False
    )
    assert await enabled.acount() == 1


async def test_reset_and_admin_revoke_invalidate_another_browser(site):
    """Keep an ordinary member's existing session in an independent client.

    Verify that password reset and administrator revocation each invalidate it immediately.
    """
    c, _ = site
    await setup(c)
    await login(c)
    uid = (
        await c.post(
            "/api/v1/admin/users",
            json={
                "email": "session-user@example.com",
                "displayName": "Session User",
                "password": "Long password 123!",
                "systemAdmin": False,
            },
        )
    ).json()["data"]["id"]
    async with httpx.AsyncClient(
        base_url=str(c.base_url), headers={"Origin": str(c.base_url).rstrip("/")}
    ) as other:
        state = await other.get("/api/v1/setup")
        other.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
        await login(other, "session-user@example.com")
        assert (await other.get("/api/v1/auth/session")).status_code == 200
        reset = (
            (await c.post(f"/api/v1/admin/users/{uid}/reset-link", json={}))
            .json()["data"]["url"]
            .split("token=")[1]
        )
        assert (
            await c.post(
                "/api/v1/auth/password-reset/confirm",
                json={"token": reset, "newPassword": "Changed password 123!"},
            )
        ).status_code == 200
        assert (await other.get("/api/v1/auth/session")).status_code == 401
        await login(other, "session-user@example.com", "Changed password 123!")
        assert (
            await c.post(f"/api/v1/admin/users/{uid}/sessions/revoke", json={})
        ).status_code == 200
        assert (await other.get("/api/v1/auth/session")).status_code == 401
        await login(other, "session-user@example.com", "Changed password 123!")
        assert (
            await c.patch(f"/api/v1/admin/users/{uid}", json={"disabled": True})
        ).status_code == 200
        assert (await other.get("/api/v1/auth/session")).status_code == 401


async def test_production_cookie_and_database_shape(
    site, static_package, tmp_path, site_environment
):
    """The production Cookie check continues to use the real database and provides valid in-package static inventory.

    Verifying existing sessions and deep links cooperate in the same application; the top-level health alias follows the
    standard DTO, while the legacy probe and database-structure assertions keep their original compatibility.

    The client replaces external TLS termination with HTTP, so it sends Cookies explicitly to verify server-side
    sessions. A real browser's Secure Cookie storage and sending are handled by the later HTTPS integration. The plan
    page refreshed with query parameters must still return index and no-cache. A login missing CSRF cannot be allowed
    because of static wiring. A legitimately logged-in session must read the real account email. Logout with a valid
    CSRF token but wrong Origin must still be rejected. The production session Cookie retains Secure, HttpOnly, and
    SameSite=Strict. Canonical readiness simultaneously requires the real database, migrations, static inventory, and a
    temporary FILE root to be available. The final version, transaction isolation, migrations, and column constraints
    are still checked item by item.
    """

    c, db = site
    await setup(c)
    # The production test still verifies login and sessions through real MySQL, replacing only external TLS
    # termination with local HTTP transport; the in-package static fixture provides the complete inventory,
    # and a degraded development environment must never bypass the formal startup gate.
    artifacts = tmp_path / "artifacts"
    artifacts.mkdir()
    config = Settings(
        database_url=db.settings.database_url,
        public_url="https://veriq.example.com",
        master_key="a" * 64,
        signing_key="b" * 64,
        artifact_directory=str(artifacts),
    )
    test_sockets = bind_loopback_sockets(0, "127.0.0.1")
    test_origin = f"http://127.0.0.1:{test_sockets[0].getsockname()[1]}"
    async with listen_control(config, db, test_sockets):
        async with httpx.AsyncClient(
            base_url=test_origin, headers={"Origin": config.public_url}, trust_env=False
        ) as other:
            state = await other.get("/api/v1/setup")
            assert "Secure" in state.headers["set-cookie"]
            async with asyncio.timeout(15):
                while (ready := await other.get("/health/ready")).status_code != 200:
                    assert ready.status_code == 503, ready.json()
                    pending = ready.json()["data"]["checks"]
                    assert {name for name, passed in pending.items() if not passed} == {
                        "schema"
                    }
                    await asyncio.sleep(0.15)
            validate_api("HealthDTOEnvelope", ready.json())
            assert ready.json()["data"] == {
                "status": "ok",
                "checks": {
                    "database": True,
                    "mysqlVersion": True,
                    "schema": True,
                    "static": True,
                    "storage": True,
                },
            }
            assert (await other.get("/api/v1/health/ready")).json()["data"] == {
                "ready": True
            }
            page = await other.get("/execution-plans?workspace=test")
            assert page.status_code == 200
            assert page.content == (static_package / "index.html").read_bytes()
            assert page.headers["cache-control"] == "no-cache"
            denied = await other.post("/api/v1/auth/login", json={})
            assert denied.status_code == 403
            validate_api("ErrorEnvelope", denied.json())
            response = await other.post(
                "/api/v1/auth/login",
                json={"email": "admin@example.com", "password": "Long password 123!"},
                headers={
                    "Cookie": "_xsrf=" + state.cookies["_xsrf"],
                    "X-CSRF-Token": state.json()["data"]["csrfToken"],
                },
            )
            assert response.status_code == 200
            session = await other.get(
                "/api/v1/account",
                headers={
                    "Cookie": "veriq_session=" + response.cookies["veriq_session"]
                },
            )
            assert session.status_code == 200
            assert session.json()["data"]["email"] == "admin@example.com"
            wrong_origin = await other.post(
                "/api/v1/auth/logout",
                json={},
                headers={
                    "Origin": "https://another.example.com",
                    "Cookie": "_xsrf="
                    + state.cookies["_xsrf"]
                    + "; veriq_session="
                    + response.cookies["veriq_session"],
                    "X-CSRF-Token": state.json()["data"]["csrfToken"],
                },
            )
            assert wrong_origin.status_code == 403
            assert wrong_origin.json()["code"] == "ORIGIN_FORBIDDEN"
            assert all(
                flag in response.headers["set-cookie"]
                for flag in ["Secure", "HttpOnly", "SameSite=Strict"]
            )
    alias = orm_alias(db.settings)

    def check_physical_schema():
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT VERSION(), @@session.time_zone, @@transaction_isolation"
            )
            version, timezone_name, isolation_level = cursor.fetchone()
            assert version.split("-", 1)[0] == site_environment.get(
                "expected_mysql_version", "8.4.13"
            )
            assert timezone_name == "+00:00"
            assert isolation_level == "REPEATABLE-READ"
            assert installed_heads(connection) == packaged_heads()
            cursor.execute(
                "SELECT COLUMN_NAME, IS_NULLABLE FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'veriq_artifacts' "
                "AND COLUMN_NAME IN ('content', 'has_content')"
            )
            assert dict(cursor.fetchall()) == {"content": "NO", "has_content": "NO"}
            cursor.execute(
                "SELECT DATETIME_PRECISION FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'veriq_attempts' "
                "AND COLUMN_NAME = 'finished_at'"
            )
            assert cursor.fetchone() == (6,)
            cursor.execute(
                "SELECT COLUMN_NAME, DATA_TYPE, DATETIME_PRECISION, COLLATION_NAME "
                "FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() "
                "AND TABLE_NAME LIKE 'veriq\\_%'"
            )
            for column, kind, precision, collation in cursor.fetchall():
                if column == "id":
                    assert kind == "bigint"
                if column in {"business_id", "user_id"}:
                    assert collation == "ascii_bin"
                if column in {"created_at", "expires_at"}:
                    assert precision == 6

    await run_orm_connection(alias, check_physical_schema)


async def test_production_https_browser_uses_built_frontend(
    site, static_package, tmp_path
):
    """The actual Vite frontend completes browser login.

    Plan-page refresh through production HTTPS Django without running a development proxy or substitute authentication;
    test inventory is generated only in a temporary package directory, and the formal packaging script and clean wheel
    install remain the responsibility of a later release task.

    The existing site fixture handles dedicated-database cleanup, migration, and initial key setup. setup creates a real
    administrator, and the browser then obtains a session through normal login. The production Application still shares
    the same real Database with the development fixture. Only the package resources resolution boundary is pointed at
    the temporary installed directory. The frontend must first run the normal pnpm build. A missing dist fails directly,
    without default skipping or substitute HTML. Copy the complete dist to the temporary package directory, including
    Vite's actual output worker. Test inventory lists all ordinary files in that directory. Each file records its real
    SHA-256 and byte length. The Vite module graph is also part of the complete inventory. The two identity metadata
    files are written afterward, excluding self-referential hashes. commit and buildId are explicitly test identities.
    This test does not prove the source-version authenticity of a formal CI release. The certificate uses an existing
    cryptography-generated temporary EC key. SAN allows only the current loopback IP and creates no external domain
    credential. Validity is limited to one hour, and the private key is written only to a pytest temporary directory.
    Private-key permissions are limited to the current user's read/write. TLS is terminated directly by Uvicorn. No
    extra reverse proxy, Vite process, or Node service is needed. Listening uses a random port to prevent conflict with
    the 5173 development source. public_url uses the actual HTTPS listening origin. The browser must therefore store
    Secure Cookies according to real rules. The Browser driver is a test child process, while the control service itself
    remains Python. The child connects to the same HTTPS application and is responsible for visible forms and page
    assertions. Do not use fixed sleeps, retry-until-green, or forced clicks. The child process exit code is the final
    success criterion. Captured output is shown only on failure, and there are no private configuration parameters
    beyond the synthetic account. The ninety-second timeout is the overall browser test limit and does not change
    product request logic. finally always closes the listener and any remaining connections. The database's final
    release is still managed by the existing site fixture.
    """

    c, db = site
    await setup(c)
    # This test must use real build output rather than the small static fixture's placeholder entry; check the
    # module graph first, then copy all files.
    # If the build was not run, fail explicitly; do not automatically invoke the release pipeline or silently
    # skip browser acceptance. The copy destination is only this test's tmp_path package directory. Existing
    # source/static/dist is not created or cleaned.
    built = Path("web/dist")
    manifest_path = built / ".vite/manifest.json"
    build_hint = "Run pnpm --filter @veriq/web build before production browser tests"
    assert manifest_path.is_file(), build_hint
    shutil.rmtree(static_package)
    shutil.copytree(built, static_package)
    # The test inventory prepares input only for observing the server's integrity gate, reading exact content
    # per file and recording stable relative paths; the formal inventory writer,
    # stage atomicity, and cleanup of old output remain implemented and verified separately by T18. At this point
    # the directory contains only Vite build output. The two identity files do not exist yet,
    # so they do not enter their own inventory.
    inventory = {
        "schemaVersion": "1.0",
        "files": [
            {
                "path": path.relative_to(static_package).as_posix(),
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "sizeBytes": path.stat().st_size,
            }
            for path in sorted(static_package.rglob("*"))
            if path.is_file()
        ],
    }
    raw = json.dumps(inventory).encode()
    (static_package / "static-manifest.json").write_bytes(raw)
    (static_package / "build-info.json").write_text(
        json.dumps(
            {
                "version": __version__,
                "commit": "f21e0d7648717534d77234f59808da36d5fefeae",
                "buildId": "t17-browser-fixture",
                "staticManifestHash": hashlib.sha256(raw).hexdigest(),
            }
        )
    )
    # Provide a short-lived loopback TLS certificate for the real Secure Cookie scenario, reusing existing
    # cryptography dependencies to generate a test key; do not bypass normal production-session conditions by
    # switching to HTTP or manually injecting a Cookie into the browser. The browser ignores only this temporary
    # certificate's trust-chain error.
    # Server-side HTTPS public_url and Origin checks still take effect.
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(datetime.now(timezone.utc) - timedelta(minutes=1))
        .not_valid_after(datetime.now(timezone.utc) + timedelta(hours=1))
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ip_address("127.0.0.1"))]),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    cert_path, key_path = tmp_path / "tls.crt", tmp_path / "tls.key"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    key_path.chmod(0o600)
    # After writing the private key, set minimal file permissions before handing it to the listener's TLS
    # configuration; the certificate and listener exist only in this isolated test,
    # registering no system CA or modifying the user browser's global trust configuration. SAN binds a loopback
    # address, avoiding domain-resolution dependency.
    # Do not disable product configuration items related to TLS verification.
    # Bind a random socket before constructing production configuration, ensuring public_url exactly matches the
    # origin the browser accesses; this makes the form request's Origin
    # naturally generated by the browser, without rewriting or forging a successful login header in the test.
    # The service uses the production ASGI factory. The existing API,
    # static adaptation, and application control slots are all in the same instance.
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    origin = f"https://127.0.0.1:{sockets[0].getsockname()[1]}"
    config = Settings(
        database_url=db.settings.database_url,
        public_url=origin,
        master_key="a" * 64,
        signing_key="b" * 64,
    )
    async with listen_control(config, db, sockets, tls_files=(cert_path, key_path)):
        # Node only runs the Playwright test driver and receives the local HTTPS origin as its only command
        # argument; the server already runs under Python in the current event loop,
        # continuing to handle real page and API requests while waiting for the child process. stdout and stderr
        # are captured together to locate assertion failures. Do not pass test-env content, sessions, or keys
        # on the command line.
        process = await asyncio.create_subprocess_exec(
            "node",
            "tests/e2e/browser/support/production-static.mjs",
            origin,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=90)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        # The child process's UI, Cookie, cache, and 404 assertions must all succeed for the test to pass;
        # failure output is kept verbatim for the report.
        # The test does not ignore later refresh or security-gate errors just because login succeeded. The fixed
        # English success sentence on standard output is not by itself a pass criterion.
        # The returncode check covers browser startup failure and script exceptions.
        assert process.returncode == 0, output.decode()
