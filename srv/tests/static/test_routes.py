"""Verify the published-directory service through the actual application factory and real HTTP requests.

Without creating substitute routes or a file server; tests separately observe registered frontend refreshes, static
caching, and error boundaries versus missing-package startup behavior.

All file responses go through actual HTTP, avoiding comparison of route-table text alone. Production configuration keeps
an HTTPS public origin; the local client only replaces external TLS termination. Valid and corrupted packages are tested
separately, avoiding a false pass obtained only through exception handling. Path attacks keep their encoded form, and
static caching uses real ETags. The complete inventory covers out-of-graph public resources, and the Vite module graph
still requires a reference-closure check. Tests connect to neither production nor isolated MySQL; production
authentication is verified separately by the auth suite. The real frontend browser integration reads build output, while
file unit tests use only small test resources. HEAD errors must keep the real 404 of GET and must not become 405 because
the fallback verb is missing. The public health alias verifies both liveness and database degradation, preventing an
error endpoint from falling back to a page. This module implements no publish writer and does not claim to verify a
formal wheel.
"""

import hashlib
import json
import mimetypes
from importlib import resources

import httpx
import pytest

from control_fixture import bind_loopback_sockets, listen_control
from srv.config.asgi import make_asgi_app
from srv.persistence.db import Database
from srv.config.settings import Settings
from srv.core.validation import validate_api


@pytest.fixture(name="production_settings")
def _production_settings(tmp_path):
    """Route checks create only an unconnected database handle and use a production HTTPS public origin.

    Avoiding development mode masking missing-package checks or Secure Cookie differences; authenticated integrations
    remain the responsibility of existing real MySQL tests.

    The database address only satisfies Settings driver validation. These tests have no migrations, users, or real SQL
    queries, so a wrong database connection cannot accidentally affect file-route assertions. public_url keeps the
    formal HTTPS constraint. The two synthetic keys only initialize existing signing configuration. No private test-env
    or external Provider is read. Scenarios needing identity state are left to the real-database fixture in the auth
    directory. File tests still use production mode and cannot omit missing-package validation.
    """
    artifacts = tmp_path / "artifacts"
    artifacts.mkdir()
    return Settings(
        database_url="mysql://unused:unused@127.0.0.1:1/unused",
        public_url="https://veriq.example.com",
        master_key="a" * 64,
        signing_key="b" * 64,
        artifact_directory=str(artifacts),
        audit_spool_directory=str(tmp_path / "audit-spool"),
    )


@pytest.fixture(name="published")
async def _published(static_package, production_settings):
    """A real Django ASGI reads the static inventory from a temporary installed package.

    Listens on a random loopback port; the client only replaces external TLS termination.
    """
    del static_package
    db = Database(production_settings)
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    try:
        async with (
            listen_control(production_settings, db, sockets) as app,
            httpx.AsyncClient(base_url=origin, trust_env=False) as client,
        ):
            yield client, app
    finally:
        await db.close()


@pytest.mark.parametrize(
    "path",
    (
        "/ /login /setup /reset /reset/confirm /account /component-preview /admin/users /workspaces "
        "/runtimes /resources /resources/element-catalogs /resources/datasets /resources/fixtures "
        "/resources/assertion /resources/environments /resources/flows /resources/cases /resources/suites "
        "/resources/requirements /quality/dashboard /quality/manual-tests /quality/test-defects "
        "/ai/generation-analysis /ai/history /reports /reports/audit /notifications /execution-plans "
        "/invitations/accept /integrations/mcp/review /errors/404 /errors/500 /errors/503 /errors/coming-soon "
        "/errors/maintenance /error-404 /error-500 /error-503 /coming-soon /maintenance"
    ).split(),
)
async def test_registered_spa_refresh_and_head(published, static_package, path):
    """Refresh each actual React route and verify the same entry bytes.

    Query parameters must not affect route eligibility. HEAD must keep the correct length with no body, and the entry
    forbids long-term caching so a new release takes effect promptly.

    The parameter list includes resource-type-specific pages and the execution-plans page. Workspace settings are
    refreshed with the real parameters of the auth and credentials tabs; other pages are refreshed with ordinary query
    parameters. Returned bytes must equal the same index, not merely a successful status. Content-Type must be HTML; a
    JSON error cannot be mistaken for the entry. The entry is explicitly no-cache, preventing an old release page from
    permanently referencing old scripts. HEAD must go through the same eligibility decision. HEAD body must be empty.
    Content-Length must still equal the GET entry byte length. Anonymous refresh success only shows the frontend can
    load; business authorization belongs to the page API.
    """
    client, _ = published
    response = await client.get(path)
    assert response.status_code == 200
    assert response.content == (static_package / "index.html").read_bytes()
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "no-cache"
    query = {"tab": "auth-credentials"} if path == "/workspaces" else {"page": "2"}
    refreshed = await client.get(path, params=query)
    assert refreshed.status_code == 200 and refreshed.content == response.content
    head = await client.head(path)
    assert head.status_code == 200 and head.content == b""
    assert head.headers["content-length"] == str(len(response.content))


async def test_published_trace_viewer_scopes_documents_and_never_serves_raw_traces(
    published, static_package
):
    client, _ = published
    for name in ("index.html", "snapshot.html"):
        relative = f"trace-viewer/{name}"
        response = await client.get(f"/{relative}")
        assert (
            response.status_code == 200
            and response.content == (static_package / relative).read_bytes()
        )
        assert "frame-ancestors 'self'" in response.headers["content-security-policy"]
        assert "form-action 'none'" in response.headers["content-security-policy"]
        assert response.headers["referrer-policy"] == "no-referrer"
    worker = await client.get("/trace-viewer/sw.bundle.js")
    assert worker.status_code == 200 and "javascript" in worker.headers["content-type"]
    assert "service-worker-allowed" not in worker.headers
    for path in (
        "/trace-viewer/trace.zip",
        "/trace-viewer/custom.html",
        "/trace-viewer/snapshot/hidden-id",
    ):
        response = await client.get(path)
        assert response.status_code == 404 and response.headers["content-type"].startswith(
            "application/json"
        )


async def test_published_guide_documents_and_catalog_use_the_static_inventory(
    published, static_package
):
    client, _ = published
    for relative in ("guides/index.html", "guides/browser/login.html"):
        response = await client.get(f"/{relative}?lang=zh&theme=dark")
        assert response.status_code == 200
        assert response.content == (static_package / relative).read_bytes()
        assert "frame-ancestors 'self'" in response.headers["content-security-policy"]
        assert "form-action 'none'" in response.headers["content-security-policy"]
        assert response.headers["referrer-policy"] == "no-referrer"
        head = await client.head(f"/{relative}")
        assert head.status_code == 200 and head.content == b""
    catalog = await client.get("/guides/browser/catalog.json")
    assert catalog.status_code == 200 and catalog.json()[0]["pages"][0]["id"] == "login"
    assert (await client.post("/guides/browser/login.html")).status_code == 405
    (static_package / "guides/browser/uncataloged.html").write_text("<!doctype html>")
    missing = await client.get("/guides/browser/uncataloged.html")
    assert missing.status_code == 404 and missing.headers["content-type"].startswith(
        "application/json"
    )


@pytest.mark.parametrize(
    "dataset_id",
    ["a0496935-19c1-4fde-9620-8d7cf7330452", "A0496935-19C1-4FDE-9620-8D7CF7330452"],
)
@pytest.mark.parametrize(
    "kind",
    (
        "element-catalogs",
        "datasets",
        "fixtures",
        "assertion",
        "environments",
        "flows",
        "cases",
        "suites",
    ),
)
async def test_resource_detail_spa_refresh_and_head(published, static_package, dataset_id, kind):
    """A detail link refresh keeps the workspace query parameters.

    An anonymous request obtains only the Web entry; reading the resource still requires the page to call
    the existing authorized endpoint afterward.
    """
    client, _ = published
    path = f"/resources/{kind}/{dataset_id}"
    params = {"workspaceId": "4e1224de-1d3e-4bf2-8336-14220ef7c3b4"}
    entry = (static_package / "index.html").read_bytes()
    response = await client.get(path, params=params)
    assert response.status_code == 200 and response.content == entry
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "no-cache"
    head = await client.head(path, params=params)
    assert head.status_code == 200 and head.content == b""
    assert head.headers["content-length"] == str(len(entry))


@pytest.mark.parametrize(
    "path",
    (
        "/api/missing /api/v1/missing /internal/v1/missing /unknown-page /bundles /reports/missing "
        "/component-preview/unknown /component-preview/data/unknown /ai /ai/settings /ai/unknown /agent "
        "/environments /resources/assertion-templates /resources/cases/unknown "
        "/resources/datasets/nope /resources/datasets/a049693519c14fde96208d7cf7330452 "
        "/resources/datasets/a0496935-19c1-4fde-9620-8d7cf733045g "
        "/resources/datasets/a0496935-19c1-4fde-9620-8d7cf7330452.html "
        "/resources/datasets/a0496935-19c1-4fde-9620-8d7cf7330452/versions "
        "/assets/missing.js /missing.css /missing.png /build-info.json /static-manifest.json "
        "/.vite/manifest.json /raw-evidence.html"
    ).split(),
)
async def test_unknown_and_missing_files_never_fallback(published, static_package, path):
    """Unknown endpoints, unregistered pages, and missing resources must return a structured error even when HTML is.

    Accepted; user evidence and internal manifests extra-placed in the publish directory must not become same-origin
    executable content merely because a physical file exists.

    First add raw HTML to the directory after startup, simulating a file that should not be public. A newly added
    directory file cannot automatically gain publish eligibility. Parameters cover APIs, internal entry points, and
    unregistered page subpaths. Missing JS, CSS, and images must also be a real 404. The two release metadata files and
    the hidden Vite graph cannot be read directly. Accept: HTML alone does not change the error branch.
    JSON Content-Type
    excludes an accidental return of the entry. ErrorEnvelope validation checks the requestId field without assuming the
    error response keeps extra headers. This preserves the existing API.send_error response semantics.
    """
    (static_package / "raw-evidence.html").write_text("untrusted evidence")
    response = await published[0].get(path, headers={"Accept": "text/html"})
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/json")
    assert response.json()["code"] == "NOT_FOUND"
    validate_api("ErrorEnvelope", response.json())


async def test_unknown_browser_document_preserves_404_without_publishing_requested_path(
    published, static_package
):
    client, _ = published
    entry = (static_package / "index.html").read_bytes()
    navigation = {
        "Accept": "text/html",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
    }
    response = await client.get("/unknown-page", headers={**navigation, "Range": "bytes=0-2"})
    assert response.status_code == 404 and response.content == entry
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "no-store"
    assert "content-range" not in response.headers
    head = await client.head("/unknown-page", headers=navigation)
    assert head.status_code == 404 and head.content == b""
    assert head.headers["content-length"] == str(len(entry))

    for path in ("/api/v1/missing", "/internal/v1/missing", "/assets/missing", "/missing.js"):
        response = await client.get(path, headers=navigation)
        assert response.status_code == 404 and response.json()["code"] == "NOT_FOUND"


async def test_published_cache_range_and_conditional_requests(published):
    """Verify the cache policy, byte ranges, and real ETag of formally published files."""

    client, _ = published
    js = await client.get("/assets/app-Abc123xy.js")
    assert js.status_code == 200
    assert js.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert js.headers["x-content-type-options"] == "nosniff"
    assert (await client.get("/favicon.svg?v=anything")).headers["cache-control"] == "no-cache"
    partial = await client.get("/assets/app-Abc123xy.js", headers={"Range": "bytes=0-6"})
    assert partial.status_code == 206 and partial.content == js.content[:7]
    assert (
        await client.get("/assets/app-Abc123xy.js", headers={"If-None-Match": js.headers["etag"]})
    ).status_code == 304


@pytest.mark.parametrize(
    "path",
    [
        "/assets/%2e%2e/index.html",
        "/assets/%252e%252e/index.html",
        "/assets/%2f..%2findex.html",
        "/assets/%5c..%5cindex.html",
        "/assets/%00.js",
    ],
)
async def test_encoded_paths_are_rejected(published, path):
    """Encoded dot segments, encoded slashes, double encoding.

    Null bytes must not be reinterpreted as valid resources at the adapter or filesystem layer; use real HTTP URLs to
    preserve escaped bytes, avoiding a false pass caused by client-side normalization.

    The encoded form of a dot segment cannot return to the static root entry. Double encoding that preserves the percent
    sign must also be rejected. An encoded slash cannot become an extra path separator. A backslash cannot rely on the
    host platform's path interpretation. A null byte cannot reach a file-open call and trigger a server error. Requests
    use URLs preserving escaped form rather than first building a local file path. Both 403 and 404 satisfy the closure
    requirement. Any 200 or 500 indicates a missing path constraint. The test does not accept HTML page content as an
    error substitute.
    """
    assert (await published[0].get(path)).status_code in {403, 404}


async def test_symlink_file_is_rejected_after_startup(published, static_package):
    """After a published resource is replaced by a symbolic link.

    It must not be served even if the target is still inside the static directory, preventing a link from bypassing the
    publish-inventory responsibility; the handler checks path components on every access, not only once at startup.

    The fixture has already let the application complete startup validation with normal files. Then it deletes the
    listed script and replaces it with a link. The link target deliberately remains in the same publish directory, so
    checking only whether the resolved path is under the root is insufficient. The client accesses the originally valid
    script URL. The service must reject the link itself rather than following the target and returning HTML. This
    scenario covers a file change between startup check and actual read. Whether the target escapes the root does not
    change the all-links-rejected rule. It does not require an attacker to be able to write the production install
    directory as a normal deployment condition.
    """
    target = static_package / "assets" / "app-Abc123xy.js"
    target.unlink()
    target.symlink_to(static_package / "index.html")
    assert (await published[0].get("/assets/app-Abc123xy.js")).status_code in {403, 404}


async def test_build_info_is_exact_manifest_bound_public_projection(published, static_package):
    """Compare the real build response, startup-validated metadata, and the complete inventory's raw-byte digest."""
    client, app = published
    response = await client.get("/api/v1/build-info")
    assert response.status_code == 200
    validate_api("BuildInfoDTOEnvelope", response.json())
    assert response.json()["data"] == json.loads((static_package / "build-info.json").read_text())
    assert (
        response.json()["data"]["staticManifestHash"]
        == hashlib.sha256((static_package / "static-manifest.json").read_bytes()).hexdigest()
    )
    assert app.components["published_site"].build_info == response.json()["data"]


@pytest.mark.parametrize(
    "missing",
    [
        "index.html",
        ".vite/manifest.json",
        "static-manifest.json",
        "build-info.json",
        "assets/app-Abc123xy.js",
    ],
)
async def test_incomplete_production_package_fails_startup(
    static_package, production_settings, missing
):
    """The production application rejects an installed package missing its entry, manifest, metadata.

    Or inventory-referenced resources before accepting requests, and the error must stably explain how to rebuild the
    release package; this boundary cannot degrade to returning file-not-found only on page access.

    Delete the entry, both manifests, build info, and a script dependency item by item. Each parameter removes exactly
    one required file. The application has not yet bound a listening port, so the error must appear during assembly. A
    file request returning 404 cannot substitute for formal startup failure. The exception message stably states that
    the installed package is incomplete or invalid. The raw missing path is retained by the exception cause for local
    diagnostics. The test does not relax to development mode. The database object is unconnected, so this failure cannot
    come from migrations or database availability. Finally, release the handle so later parameters use an independent
    event loop.
    """
    (static_package / missing).unlink()
    db = Database(production_settings)
    try:
        with pytest.raises(ValueError, match="Production static package is incomplete or invalid"):
            make_asgi_app(production_settings, db)
    finally:
        await db.close()


@pytest.mark.parametrize(
    "change", ["hash", "version", "secret", "path", "missing-entry", "symlink"]
)
async def test_invalid_package_metadata_is_rejected(static_package, production_settings, change):
    """The manifest hash, package version, and public-field constraints must be verified at production startup.

    Manifest paths cannot escape and the entry must be registered. Deliberately corrupt each independent invariant so
    valid files do not mask incorrect release metadata.

    The hash parameter breaks only the binding between public identity and inventory. The version parameter makes the
    frontend and backend declare different release versions. The secret parameter verifies the strict public DTO rejects
    an extra key field. The path parameter writes an out-of-bounds Vite output reference. The missing-entry parameter
    stops the Vite graph from registering index. When the graph is modified, synchronize the inventory byte hash and
    length. Then recompute the complete inventory identity so the failure truly reaches the graph-validation branch. The
    symlink parameter replaces only the entry file, covering startup-stage link rejection. All these errors must appear
    before creating a servable Application.
    """
    metadata_path = static_package / "build-info.json"
    metadata = json.loads(metadata_path.read_text())
    match change:
        case "hash":
            metadata["staticManifestHash"] = "0" * 64
        case "version":
            metadata["version"] = "999.0.0"
        case "secret":
            metadata["masterKey"] = "synthetic-private-value"
        case "path" | "missing-entry":
            manifest_path = static_package / ".vite/manifest.json"
            manifest = (
                {"index.html": {"file": "../outside.js", "isEntry": True}}
                if change == "path"
                else {}
            )
            raw = json.dumps(manifest).encode()
            manifest_path.write_bytes(raw)
            inventory_path = static_package / "static-manifest.json"
            inventory = json.loads(inventory_path.read_text())
            for entry in inventory["files"]:
                if entry["path"] == ".vite/manifest.json":
                    entry.update(sha256=hashlib.sha256(raw).hexdigest(), sizeBytes=len(raw))
            inventory_raw = json.dumps(inventory).encode()
            inventory_path.write_bytes(inventory_raw)
            metadata["staticManifestHash"] = hashlib.sha256(inventory_raw).hexdigest()
        case _:
            index = static_package / "index.html"
            index.unlink()
            index.symlink_to(static_package / "favicon.svg")
    metadata_path.write_text(json.dumps(metadata))
    db = Database(production_settings)
    try:
        with pytest.raises(ValueError, match="Production static package is incomplete or invalid"):
            make_asgi_app(production_settings, db)
    finally:
        await db.close()


async def test_development_boots_without_dist_and_does_not_claim_release(
    production_settings, monkeypatch, tmp_path
):
    """The development backend can start independently and serve health checks with no frontend output at all.

    Build info is explicitly unavailable without fabricating a formal hash; development pages are served by Vite, so the
    API port does not take over the SPA.

    Resource resolution is replaced with a completely nonexistent package directory. The development public_url uses the
    browser's Vite origin. The same real factory must still assemble successfully. Liveness needs no real database
    connection. Build info cannot use an empty string or all-zero digest to fake a normal release. It must return the
    agreed 503 and stable error code. The login page on the backend development port remains a structured 404. This
    shows frontend and backend can be debugged separately without staging first. The test closes connections at the end,
    avoiding a random port remaining occupied.
    """
    monkeypatch.setattr(resources, "files", lambda anchor: tmp_path / "absent-package")
    settings = production_settings.model_copy(
        update={"environment": "development", "public_url": "http://127.0.0.1:5173"}
    )
    db = Database(settings)
    sockets = bind_loopback_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    try:
        async with (
            listen_control(settings, db, sockets),
            httpx.AsyncClient(base_url=origin, trust_env=False) as client,
        ):
            assert (await client.get("/api/v1/health/live")).status_code == 200
            info = await client.get("/api/v1/build-info")
            assert info.status_code == 503
            assert info.json()["code"] == "BUILD_INFO_UNAVAILABLE"
            assert (await client.get("/login")).status_code == 404
    finally:
        await db.close()


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
async def test_spa_unsafe_methods_never_return_html(published, method):
    """Page and resource routes allow only reading the entry; non-read verbs must be rejected by existing Origin.

    CSRF gates or a method check, so even an attacker declaring HTML cannot get a success page that hides a failed
    write.

    Parameters cover all common write verbs and OPTIONS. The target is an already registered plan page where GET
    succeeds. A write request without CSRF or a same-origin context should be rejected first. Although OPTIONS is a safe
    method, it cannot serve as an SPA read entry. 403 is allowed because existing security checks run before method
    dispatch. 405 is allowed because an unsupported method should be explicitly rejected. Both errors must return JSON.
    A page 200 must not be accepted to mask an invalid write. The test does not disable the application's original
    xsrf_cookies.
    """
    response = await published[0].request(
        method, "/execution-plans", headers={"Accept": "text/html"}
    )
    assert response.status_code in {403, 405}
    assert response.headers["content-type"].startswith("application/json")


@pytest.mark.parametrize(
    "change",
    ["bytes", "size", "duplicate", "extra-field", "traversal", "missing-index", "unlisted-file"],
)
async def test_complete_inventory_is_verified_before_boot(
    static_package, production_settings, change
):
    """The complete release inventory independently covers copied public files outside the Vite module graph.

    Exact bytes, lengths, and paths must all be verified; extra files and duplicate entries are also rejected,
    preventing old output and user evidence from being mixed in and mistaken for the same release package.

    The bytes parameter changes only an out-of-graph public resource, proving the complete inventory needs content
    validation. The size parameter keeps the digest but falsifies the declared length. The duplicate parameter adds a
    fully duplicate record, which cannot be silently collapsed by a set. The extra-field parameter checks the strict
    field boundary of inventory entries. The traversal parameter changes a path to a parent-directory reference. The
    missing-index parameter removes the required entry record. The unlisted-file parameter adds an unregistered worker.
    After changing the inventory, the top-level build hash is always recomputed, so rejection cannot come only from an
    old top-level digest mismatch. The directory file set must exactly match the inventory and both internal metadata
    files.
    """
    inventory_path = static_package / "static-manifest.json"
    inventory = json.loads(inventory_path.read_text())
    match change:
        case "bytes":
            (static_package / "favicon.svg").write_text("changed public bytes")
        case "size":
            inventory["files"][0]["sizeBytes"] += 1
        case "duplicate":
            inventory["files"].append(inventory["files"][0])
        case "extra-field":
            inventory["files"][0]["privateValue"] = "synthetic"
        case "traversal":
            inventory["files"][0]["path"] = "../outside"
        case "missing-index":
            inventory["files"] = [
                entry for entry in inventory["files"] if entry["path"] != "index.html"
            ]
        case _:
            (static_package / "forgotten-worker.js").write_text("unexpected output")
    raw = json.dumps(inventory).encode()
    inventory_path.write_bytes(raw)
    info_path = static_package / "build-info.json"
    info = json.loads(info_path.read_text())
    info["staticManifestHash"] = hashlib.sha256(raw).hexdigest()
    info_path.write_text(json.dumps(info))
    db = Database(production_settings)
    try:
        with pytest.raises(ValueError, match="Production static package is incomplete or invalid"):
            make_asgi_app(production_settings, db)
    finally:
        await db.close()


@pytest.mark.usefixtures("static_package")
async def test_complete_inventory_allows_public_file_absent_from_vite_graph(
    production_settings, monkeypatch, tmp_path
):
    """A valid complete inventory should allow copied public files outside the Vite module graph to pass startup.

    HTTP reads, ensuring that a RED from an inventory-format change is a real missing feature rather than invalid test
    input; do not treat the module import graph as the complete artifact closure.

    The fixture's favicon has a complete inventory record but no Vite module reference. It is a legitimate public copied
    resource and must not block production startup. Change to an unrelated working directory before invoking the real
    factory. Resource resolution must continue to use the installed package and cannot fall back to a
    repository-relative path. Start no listening port so startup acceptance of the new format can be observed precisely.
    An old Vite graph-hash adapter would produce a substantive RED here. Convert the caught error into a clear assertion
    failure, avoiding recording a missing feature as a fixture typo. File HTTP accessibility is verified separately by
    the favicon cache test. Keep the correspondence between this test name and the historical RED.
    """
    monkeypatch.chdir(tmp_path)
    db = Database(production_settings)
    try:
        try:
            make_asgi_app(production_settings, db)
        except ValueError as error:
            pytest.fail(f"Valid complete static inventory was rejected: {error}")
    finally:
        await db.close()


async def test_declared_health_aliases_keep_canonical_outage_envelopes(
    published, production_settings, django_db_blocker
):
    """Public health aliases must follow the existing status and checks contract.

    An unavailable database only degrades readiness, while process liveness still succeeds. The legacy API probe
    response stays compatible, and an alias fix cannot rewrite the existing client protocol.

    The database account in published is deliberately unavailable. Process live should not try to connect to this
    database. live must still return the standard ok and process check. A known database error in ready should become an
    identifiable 503. The degraded envelope still passes HealthDTOEnvelope validation. A failed connection makes the
    database, version, migration and INLINE attachment checks false. The static inventory remains available. The
    response must not leak driver exceptions. The legacy API liveness keeps the alive field. Canonical readiness with a
    successful real database is covered by the production Cookie integration test. Here all five dependency fields are
    checked completely; other checks cannot be omitted because the database is unavailable.
    """
    client, _ = published
    live = await client.get("/health/live")
    assert live.status_code == 200
    validate_api("HealthDTOEnvelope", live.json())
    assert live.json()["data"] == {"status": "ok", "checks": {"process": True}}
    assert production_settings.attachment_backend == "INLINE"
    # Allow the readiness probe to attempt the fixture's deliberately unavailable TCP endpoint.
    with django_db_blocker.unblock():
        ready = await client.get("/health/ready")
    assert ready.status_code == 503
    validate_api("HealthDTOEnvelope", ready.json())
    assert ready.json()["data"] == {
        "status": "degraded",
        "checks": {
            "database": False,
            "mysqlVersion": False,
            "schema": False,
            "static": True,
            "storage": False,
        },
    }
    assert (await client.get("/api/v1/health/live")).json()["data"] == {"alive": True}


async def test_native_health_and_build_probes_work_without_audit_storage(
    published, monkeypatch, django_db_blocker
):
    """Verify that liveness, degraded readiness, and build-info probes are independent of operation-audit storage."""
    pytest.importorskip("MySQLdb")
    from srv.transport import native_control

    async def reject_audit_write(*args, **kwargs):
        raise AssertionError("Deployment probe reached the operation audit writer")

    monkeypatch.setattr(native_control, "record_operation_audit", reject_audit_write)
    client, _ = published
    live = await client.get("/health/live", headers={"Authorization": "Bearer ignored-probe"})
    assert live.is_success and live.json()["data"] == {"status": "ok", "checks": {"process": True}}
    assert (await client.get("/api/v1/health/live")).json()["data"] == {"alive": True}
    with django_db_blocker.unblock():
        ready = await client.get("/health/ready")
        legacy = await client.get("/api/v1/health/ready")
    assert ready.status_code == 503 and ready.json()["data"]["status"] == "degraded"
    assert legacy.status_code == 500 and legacy.json()["code"] == "READINESS_UNAVAILABLE"
    build = await client.get("/api/v1/build-info")
    assert build.is_success
    validate_api("BuildInfoDTOEnvelope", build.json())
    head = await client.head("/api/v1/build-info")
    assert head.is_success and not head.content
    assert head.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/missing",
        "/internal/v1/missing",
        "/assets/missing.js",
        "/unknown-page",
        "/ai",
        "/environments",
        "/resources/assertion-templates",
    ],
)
async def test_unknown_head_is_real_404_without_html(published, path):
    """HEAD requests for unknown endpoints, static resources, and unregistered pages must also keep a real 404.

    Must not become a method error because the fallback lacks a HEAD alias; the error header remains JSON and carries no
    HTML body, avoiding a split between probe and GET semantics.

    Requests provide no Accept, so content negotiation cannot be relied on to trigger the correct branch. HEAD for an
    unknown path should not return the SPA entry. An empty body is a HEAD protocol requirement, not an alternative
    signal of a success page. The status must be explicitly 404; any client error cannot be accepted. This check targets
    fallback paths and does not change the method contract of business endpoints.
    """
    response = await published[0].head(path)
    assert response.status_code == 404
    assert response.content == b""
    assert response.headers["content-type"].startswith("application/json")


@pytest.mark.parametrize("alias", ["/INDEX.HTML", "/Index.html"])
async def test_published_entry_requires_exact_root_filename(published, static_package, alias):
    """Real requests verify that only the exactly spelled root entry can return the page.

    Even if the underlying filesystem allows another case to read the same file, the public path does not expand
    accordingly.

    Normal entry bytes remain readable, and both variants' GET and HEAD return a structured 404, confirming the
    rejection comes from actual request semantics.
    """
    client, _ = published
    response = await client.get("/index.html")
    assert response.status_code == 200
    assert response.content == (static_package / "index.html").read_bytes()
    blocked = await client.get(alias, headers={"Accept": "text/html"})
    assert blocked.status_code == 404
    assert blocked.headers["content-type"].startswith("application/json")
    assert blocked.json()["code"] == "NOT_FOUND"
    head = await client.head(alias)
    assert head.status_code == 404 and head.content == b""
    assert head.headers["content-type"].startswith("application/json")


@pytest.mark.parametrize(
    "path,custom_mime",
    [
        (f"raw-evidence{suffix}", None)
        for suffix in ".html .htm .HTML .HTM .hTm .shtml .SHTML .xhtml .XHTML .xht .XHT".split()
    ]
    + [
        ("INDEX.HTML", None),
        ("Index.html", None),
        ("nested/index.html", None),
        ("guides/browser/uncataloged.html", None),
        ("raw-evidence.custom-html", "text/html"),
        ("raw-evidence.custom-xhtml", "application/xhtml+xml"),
        ("raw-evidence.custom-html", "TEXT/HTML"),
        ("raw-evidence.custom-xhtml", "APPLICATION/XHTML+XML"),
        ("raw-evidence.mimefile-html", "text/html;charset=utf-8"),
        ("raw-evidence.mimefile-xhtml", "application/xhtml+xml;charset=utf-8"),
        ("raw-evidence.parameter-html", " \tTeXt/HtMl \t; charset=UTF-8 "),
        ("raw-evidence.parameter-xhtml", "  APPLICATION/XHTML+XML ; charset=utf-8 "),
        ("raw-evidence.parameter-html", 'text/html; charset=utf-8; profile="a;b"'),
        ("raw-evidence.parameter-xhtml", 'application/xhtml+xml;profile="format;v=1"'),
    ],
)
async def test_non_entry_html_mime_is_rejected_with_valid_inventory(
    static_package, production_settings, monkeypatch, tmp_path, path, custom_mime
):
    """Reject HTML and XHTML inventory entries outside the explicit document allowlist.

    XHTML inventory entries whose byte digests match must be rejected at production startup; recompute file length, file
    hash, and build-inventory hash for each variant, distinguishing inventory path-closure checks from the publish-type
    gate.

    The extension parameters cover lowercase, uppercase, mixed case, and both XHTML suffixes. shtml and custom MIME
    aliases use standard-library type mapping. MIME value case likewise cannot change the browser's interpretation of an
    HTML document. Parameterized aliases also parse through a real mime.types file, and one cannot assume the standard
    library drops charset. The no-space parameter form is a real value a normal host type file can retain. Other
    registered values cover outer whitespace, mixed case, and multiple parameters. Quotes or semicolons in parameters
    must not change the media-type body before the first separator. These cases still use the same valid inventory, and
    registration content changes cannot bypass file-integrity validation. The custom mapping represents an additional
    HTML type registered by the host, not a replacement file handler. Trigger standard-library initialization first,
    then modify and automatically restore the public mapping within the test scope. INDEX.HTML and Index.html are
    separate documents on a case-sensitive system and must hit the type gate; on a case-insensitive system they
    reference the same entry bytes, but the inventory path cannot match the actual directory name. nested/index.html is
    still a separate document and cannot gain root-entry eligibility. Manifest byte identity is updated with the new
    record and cannot pass by relying on the old top-level hash. The Vite module graph and normal root entry remain
    valid. The exception cause must correspond to the actual filesystem failure point. The existing normal favicon,
    script, CSS, and range-cache tests continue to provide positive public-resource checks. This check does not scan
    content or attempt to infer potential scripts in ordinary text. The test does not write the additional file to a
    hidden directory, ensuring it enters the candidate public set. index.html keeps its original bytes and manifest
    declaration, so the valid entry is not broken. The additional document has no Vite module reference, simulating a
    copied rather than bundled-imported file. Its content contains no runtime credentials or real business data. The new
    file path uses relative POSIX form. The actual directory file set changes together with the inventory record.
    Production configuration keeps the existing HTTPS constraint and synthetic keys. Rejection happens before startup
    with no browser or database identity involved.
    """
    # The MIME type table is lazily loaded by the standard library; finish initialization before modifying the
    # public mapping, ensuring custom suffixes truly go through the type decision used by the real file handler.
    # monkeypatch restores only the suffixes registered by this test without replacing the query function. All
    # aliases cover HTML and XHTML separately, and hardcoded suffix lists are not used to pass. Normal default
    # extensions make no type-table changes.
    mimetypes.guess_type("index.html")
    if custom_mime is not None:
        extension = "." + path.rsplit(".", 1)[1]
        # Host type files split on whitespace, but a charset parameter tight against the media type is still
        # retained; reproduce this entry through the standard library's actual file parsing and registration API,
        # preserving the production MIME query and Content-Type generation path.
        # Registered values with outer whitespace go through the real type-registration API, avoiding letting
        # file-column rules change the input under test. A temporary placeholder record exists only so monkeypatch
        # automatically restores later add_type changes to the same public table.
        if extension.startswith(".mimefile-"):
            mime_file = tmp_path / "host.mime.types"
            mime_file.write_text(f"{custom_mime} {extension[1:]}\n")
            parsed = mimetypes.read_mime_types(mime_file)
            assert parsed is not None and parsed[extension] == custom_mime
            custom_mime = parsed[extension]
        monkeypatch.setitem(mimetypes.types_map, extension, "application/octet-stream")
        mimetypes.add_type(custom_mime, extension)
    target = static_package / path
    target.parent.mkdir(parents=True, exist_ok=True)
    content = b"<!doctype html><html><body>Copied evidence</body></html>"
    expected_error = (
        "Unlisted or missing browser guide file"
        if path.startswith("guides/")
        else "Non-entry HTML in static inventory"
    )
    # Exclusive creation avoids overwriting the entry on a case-insensitive filesystem; if the system interprets a
    # variant as the same file, the inventory alias recomputes the digest from the entry's original bytes.
    # At this point the directory has only the exact entry name, and failure should come from inventory path-set
    # comparison; any other unexpected conflict with an added file is directly judged a test failure.
    try:
        with target.open("xb") as stream:
            stream.write(content)
    except FileExistsError:
        assert path in {"INDEX.HTML", "Index.html"}
        assert target.samefile(static_package / "index.html")
        content = target.read_bytes()
        expected_error = "Unlisted static package file"
    inventory_path = static_package / "static-manifest.json"
    inventory = json.loads(inventory_path.read_text())
    # The additional record uses actual length and digest, ensuring content passes validation when read by path;
    # existing required files and module references remain complete, then the directory name is checked.
    inventory["files"].append(
        {
            "path": path,
            "sha256": hashlib.sha256(content).hexdigest(),
            "sizeBytes": len(content),
        }
    )
    raw = json.dumps(inventory).encode()
    inventory_path.write_bytes(raw)
    info_path = static_package / "build-info.json"
    info = json.loads(info_path.read_text())
    # The top-level build hash must be recomputed with the inventory raw bytes; otherwise the negative sample
    # fails early at the identity-binding stage and cannot prove the non-entry HTML gate. Keep the existing
    # version, commit, and buildId, updating only the inventory identity that actually changed. Do not
    # reformat the inventory after parsing before hashing.
    # Written bytes are exactly the bytes the server reads.
    info["staticManifestHash"] = hashlib.sha256(raw).hexdigest()
    info_path.write_text(json.dumps(info))
    db = Database(production_settings)
    try:
        with pytest.raises(
            ValueError, match="Production static package is incomplete or invalid"
        ) as failure:
            make_asgi_app(production_settings, db)
        # The outer error uniformly reports release-validation failure, so check the inner cause precisely,
        # preventing another manifest corruption from failing early and still passing this filename-and-type
        # boundary check.
        assert str(failure.value.__cause__) == expected_error
    finally:
        await db.close()
