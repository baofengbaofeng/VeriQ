"""Every registered API method in the production application must have a generatable contract.

Offline writes are registered only on historical fixtures.
"""

import re

from django.urls import resolve

from srv.config.routes import control_routes
from srv.config.asgi import make_asgi_app
from srv.persistence.db import Database
from srv.config.settings import Settings
from srv.core.validation import api_document


def expected_security(action, method):
    """Check the document against the registered entry points and identity protocols.

    Read requests have no CSRF, and external tokens apply only to approved plan operations.
    """
    if action in {
        "public-live",
        "public-ready",
        "live",
        "health",
        "build-info",
        "oauth-config",
        "enrollment-request",
        "enrollment-poll",
    } or (action, method) == ("setup", "GET"):
        return []
    if action in {
        "service-enroll",
        "expired-leases/reap",
        "fixture-cleanups/reconcile",
        "capacity/reconcile",
        "artifacts/expire",
        "lifecycle/expire",
    }:
        return [{"ServiceToken": []}]
    if action in {
        "activate",
        "claim",
        "content",
        "credential-resolve",
        "dataset-http",
        "dataset-static",
        "device-info",
        "device-logout",
        "device-rotate",
        "events",
        "finish",
        "heartbeat",
        "issuer-trust",
        "reconcile",
        "upload-chunk",
        "upload-create",
    }:
        return [{"DeviceToken": []}]
    if action in {"setup", "login", "reset-request", "reset-confirm", "accept-invitation"}:
        return [{"CsrfToken": []}]
    if action == "desktop-audit-ingest":
        return [{"EmployeeOAuth": ["veriq:employee"]}]
    session = {"WebSession": []}
    if method != "GET":
        session["CsrfToken"] = []
    options = [session]
    if action in {"mcp-review", "mcp-decision"}:
        return options
    if action in {"plan-trigger", "ci-report", "ci-junit", "run", "run-cancel"}:
        options.append({"ServiceToken": []})
    options.append({"EmployeeOAuth": ["veriq:employee"]})
    return options


async def test_openapi_matches_registered_production_methods_and_authentication():
    """Cross-check the routes, verbs, and permission declarations that production components hand to Django.

    Confirm that every verb has an actual handler.
    """
    config = Settings(
        database_url="mysql://test:test@127.0.0.1/veriq_test",
        public_url="http://127.0.0.1:18889",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    db = Database(config)
    app = make_asgi_app(config, db)
    try:
        routes = control_routes()
        contract = api_document()["paths"]
        runtime_paths = {
            "/api/v1/runtime/jobs/claim": "/internal/v1/jobs/claim",
            "/api/v1/runtime/attempts/{attemptId}/heartbeat": "/internal/v1/attempts/{attemptId}/heartbeat",
            "/api/v1/runtime/enrollments": "/api/v1/runtime-enrollments",
            "/api/v1/runtime/enrollments/poll": "/api/v1/runtime-enrollments/poll",
            "/api/v1/runtime/enrollments/inspect": "/api/v1/runtime-enrollments/inspect",
            "/api/v1/runtime/enrollments/{enrollmentId}/approve": "/api/v1/runtime-enrollments/{enrollmentId}/approve",
            "/api/v1/runtime/self": "/internal/v1/runtime",
        }
        for current, legacy in runtime_paths.items():
            assert legacy not in contract, f"Stale Runtime operation at {legacy}"
            assert current in contract, f"Missing canonical Runtime operation at {current}"
        assert all(
            path.startswith("/internal/v1/maintenance/")
            for path in contract
            if path.startswith("/internal/v1/")
        )
        matched = set()
        for path, operations in contract.items():
            sample = re.sub(
                r"\{\w+\}",
                "00000000-0000-4000-8000-000000000001",
                path.replace("{sha256}", "a" * 64)
                .replace("{secretRef}", "sample")
                .replace("{number}", "1"),
            )
            matches = [
                index
                for index, (pattern, _, _) in enumerate(routes)
                if re.fullmatch(pattern, sample)
            ]
            assert len(matches) == 1, path
            index = matches[0]
            assert index not in matched, path
            matched.add(index)
            _, action, methods = routes[index]
            view = resolve(sample, urlconf=app.urlconf).func
            assert (
                {method.upper() for method in operations} == set(methods) == view.native_methods
            ), path
            assert view.action == action
            for name, operation in operations.items():
                security = expected_security(action, name.upper())
                assert operation["security"] == security, (path, name)
        assert len(matched) == len(routes)
    finally:
        await app.close()
        await db.close()
