"""Register Django control-plane operations, the static installation inventory, and application services."""

from typing import Any

from srv.accounts.auth.oauth import OAuthVerifier
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias
from srv.accounts.delivery import Delivery, ResetDispatcher, SMTPDelivery
from srv.notifications.notification_watcher import NotificationWatcher
from srv.config.published_site import load_published_site
from srv.mcp_api.configuration import configured_approval_bindings
from srv.operations.readiness import ReadinessMonitor
from srv.table_queries.services.table_query import TableQuerySweeper
from srv.config.settings import Settings


def control_routes() -> list[tuple[str, str, tuple[str, ...]]]:
    """Register the unique paths, actions, and allowed methods of public operations."""
    return [
        ("/health/live", "public-live", ("GET",)),
        ("/health/ready", "public-ready", ("GET",)),
        ("/api/v1/build-info", "build-info", ("GET", "HEAD")),
        ("/api/v1/examples/sample-workspace", "sample-workspace-example", ("GET",)),
        ("/api/v1/admin/audit", "admin-audit", ("GET",)),
        ("/api/v1/admin/audit/options", "admin-audit-options", ("GET",)),
        ("/api/v1/audit/desktop-events", "desktop-audit-ingest", ("POST",)),
        ("/api/v1/audit/ui-events", "ui-audit-ingest", ("POST",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/role-policy", "role-policy", ("GET", "PUT")),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/manual-tests", "manual-tests", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/manual-tests/([0-9a-fA-F-]{36})",
            "manual-test",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/manual-tests/([0-9a-fA-F-]{36})/steps/([0-9]{1,3})",
            "manual-test-step",
            ("PUT",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/manual-tests/([0-9a-fA-F-]{36})/complete",
            "manual-test-complete",
            ("POST",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/test-defects", "test-defects", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/test-defects/execution-options",
            "test-defect-execution-options",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/test-defects/([0-9a-fA-F-]{36})",
            "test-defect",
            ("GET", "PATCH"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/test-defects/([0-9a-fA-F-]{36})/attachments/([0-9a-fA-F-]{36})",
            "test-defect-attachment",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/mcp-operations/([0-9a-fA-F-]{36})",
            "mcp-review",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/mcp-operations/([0-9a-fA-F-]{36})/decision",
            "mcp-decision",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/table-queries/import-preview",
            "table-import-preview",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resource-version-options",
            "version-options",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/requirement-documents",
            "requirement-documents",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/requirement-documents/([0-9a-fA-F-]{36})"
            "/original",
            "requirement-original",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/requirement-documents/([0-9a-fA-F-]{36})",
            "requirement-document",
            ("GET", "PATCH"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/requirement-documents/([0-9a-fA-F-]{36})/retry",
            "requirement-parse-retry",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/requirement-documents/([0-9a-fA-F-]{36})/case-links",
            "requirement-case-links",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/requirement-documents/([0-9a-fA-F-]{36})"
            "/case-links/([0-9a-fA-F-]{36})",
            "requirement-case-link",
            ("DELETE",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resource-version-options/([0-9a-fA-F-]{36})",
            "version-option",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/turns/([0-9a-fA-F-]{36})"
            "/attachments/([0-9a-fA-F-]{36})",
            "agent-turn-attachment",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/turns/([0-9a-fA-F-]{36})",
            "agent-turn",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/table-queries",
            "table-queries",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/table-queries/([0-9a-fA-F-]{36})",
            "table-query",
            ("GET", "PUT", "DELETE"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans/resolve",
            "resolve-plan",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans",
            "execution-plans",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans/([0-9a-fA-F-]{36})",
            "execution-plan",
            ("GET", "PUT", "DELETE"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans/([0-9a-fA-F-]{36})/trigger",
            "plan-trigger",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/execution-plans/([0-9a-fA-F-]{36})/matrix-preview",
            "plan-matrix-preview",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/ci-report",
            "ci-report",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/junit",
            "ci-junit",
            ("GET",),
        ),
        ("/api/v1/runtime/issuer", "issuer-trust", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/bundles", "bundle-history", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/bundles/([0-9a-fA-F-]{36})", "bundle", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/settings", "agent-settings", ("GET", "PUT")),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions", "agent-sessions", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})",
            "agent-session",
            ("GET", "DELETE", "PATCH"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/turns",
            "agent-turns",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/turns/stream",
            "agent-turn-stream",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})"
            "/turns/([0-9a-fA-F-]{36})/confirm",
            "agent-confirm",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})/tasks",
            "agent-tasks",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})"
            "/tasks/([0-9a-fA-F-]{36})/stop",
            "agent-task-stop",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/agent/sessions/([0-9a-fA-F-]{36})"
            "/turns/([0-9a-fA-F-]{36})/workspace-form",
            "agent-workspace-form",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/providers", "ai-providers", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/providers/([0-9a-fA-F-]{36})",
            "ai-provider",
            ("GET", "PUT", "DELETE"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/providers/([0-9a-fA-F-]{36})/connection-tests",
            "ai-connection",
            ("POST",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/context", "ai-context", ("POST",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations", "ai-generations", ("POST", "GET")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations/usage",
            "ai-generation-usage",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations/([0-9a-fA-F-]{36})",
            "ai-generation",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations/([0-9a-fA-F-]{36})/review",
            "ai-review",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/ai/generations/([0-9a-fA-F-]{36})/cancel",
            "ai-cancel",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/reconcile",
            "attempt-audit",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/report/header",
            "report-header",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/report/cases",
            "report-cases",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/report/artifacts",
            "report-run-artifacts",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/diagnostics",
            "report-diagnostics",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/report",
            "report",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/display",
            "report-display",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/events/stream",
            "report-stream",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/history",
            "report-history",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/artifacts",
            "report-artifacts",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/artifacts/([0-9a-fA-F-]{36})",
            "report-artifact",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/audit", "report-audit", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/audit/options", "report-audit-options", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runs", "runs", ("GET", "POST")),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/quality/dashboard", "quality-dashboard", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/quality/evidence-sources",
            "evidence-sources",
            ("GET", "PUT"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/quality/evidence-connections",
            "evidence-connections",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/quality/evidence-connections/([0-9a-fA-F-]{36})",
            "evidence-connection",
            ("PUT",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/quality/evidence-connections/([0-9a-fA-F-]{36})/check",
            "evidence-connection-check",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/database-evidence",
            "run-database-evidence",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/database-evidence/verify",
            "verify-run-database-evidence",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/database-evidence/verify-v2",
            "verify-run-database-evidence-v2",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/system-logs",
            "run-system-logs",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/system-logs/collect",
            "collect-system-logs",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/test-defects/([0-9a-fA-F-]{36})/repair-context",
            "defect-repair-context",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})", "run", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runs/([0-9a-fA-F-]{36})/cancel",
            "run-cancel",
            ("POST",),
        ),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/datasets/http", "dataset-http", ("POST",)),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/datasets/static",
            "dataset-static",
            ("POST",),
        ),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/finish", "finish", ("POST",)),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/events", "events", ("POST",)),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/artifact-uploads",
            "upload-create",
            ("POST",),
        ),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/artifact-uploads/([0-9a-fA-F-]{36})",
            "upload-chunk",
            ("PUT",),
        ),
        (
            "/api/v1/runtime/workspaces/([0-9a-fA-F-]{36})/attempts/([0-9a-fA-F-]{36})/content/([0-9a-f]{64})",
            "content",
            ("GET",),
        ),
        ("/internal/v1/maintenance/expired-leases/reap", "expired-leases/reap", ("POST",)),
        (
            "/internal/v1/maintenance/fixture-cleanups/reconcile",
            "fixture-cleanups/reconcile",
            ("POST",),
        ),
        ("/internal/v1/maintenance/capacity/reconcile", "capacity/reconcile", ("POST",)),
        ("/internal/v1/maintenance/artifacts/expire", "artifacts/expire", ("POST",)),
        ("/internal/v1/maintenance/lifecycle/expire", "lifecycle/expire", ("POST",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/operations/metrics",
            "operations-metrics",
            ("GET",),
        ),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/reconcile", "reconcile", ("POST",)),
        ("/api/v1/runtime/jobs/claim", "claim", ("POST",)),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/activate", "activate", ("POST",)),
        ("/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/heartbeat", "heartbeat", ("POST",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/credential-delivery",
            "runtime-delivery",
            ("PUT",),
        ),
        ("/api/v1/runtime/enrollments/service", "service-enroll", ("POST",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts",
            "service-accounts",
            ("GET", "POST"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts/([0-9a-fA-F-]{36})/tokens",
            "service-token-issue",
            ("POST", "GET"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts/([0-9a-fA-F-]{36})/disable",
            "service-account-disable",
            ("POST",),
        ),
        (
            (
                "/api/v1/workspaces/([0-9a-fA-F-]{36})/service-accounts/([0-9a-fA-F-]{36})/tokens/([0-9a-fA-F-]{36})/re"
                "voke"
            ),
            "service-token-revoke",
            ("POST",),
        ),
        ("/api/v1/runtime/enrollments", "enrollment-request", ("POST",)),
        ("/api/v1/runtime/enrollments/poll", "enrollment-poll", ("POST",)),
        ("/api/v1/runtime/enrollments/inspect", "enrollment-inspect", ("POST",)),
        ("/api/v1/runtime/enrollments/([0-9a-fA-F-]{36})/approve", "enrollment-approve", ("POST",)),
        ("/api/v1/runtime/self", "device-info", ("GET",)),
        ("/api/v1/runtime/token/rotate", "device-rotate", ("POST",)),
        ("/api/v1/runtime/logout", "device-logout", ("POST",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes", "runtimes", ("GET",)),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})", "runtime", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/grants",
            "runtime-grants",
            ("PUT",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/trust",
            "runtime-trust",
            ("PUT",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/runtimes/([0-9a-fA-F-]{36})/revoke",
            "runtime-revoke",
            ("POST",),
        ),
        ("/api/v1/setup", "setup", ("GET", "POST")),
        ("/api/v1/auth/login", "login", ("POST",)),
        ("/api/v1/auth/oauth/config", "oauth-config", ("GET",)),
        ("/api/v1/auth/session", "session", ("GET",)),
        ("/api/v1/auth/logout", "logout", ("POST",)),
        ("/api/v1/auth/password-reset", "reset-request", ("POST",)),
        ("/api/v1/auth/password-reset/confirm", "reset-confirm", ("POST",)),
        ("/api/v1/account", "account", ("GET",)),
        ("/api/v1/account/preferences", "preferences", ("GET", "PATCH")),
        ("/api/v1/account/password", "password", ("POST",)),
        ("/api/v1/account/sessions", "sessions", ("GET",)),
        ("/api/v1/account/sessions/revoke", "revoke-own", ("POST",)),
        ("/api/v1/account/sessions/([0-9a-fA-F-]{36})", "revoke-session", ("DELETE",)),
        ("/api/v1/notifications", "notification-list", ("GET",)),
        ("/api/v1/notifications/read-all", "notification-read-all", ("POST",)),
        ("/api/v1/notifications/agent-seen", "notification-agent-seen", ("POST",)),
        ("/api/v1/notifications/stream", "notification-stream", ("POST",)),
        (
            "/api/v1/notifications/([0-9a-fA-F-]{8}(?:-[0-9a-fA-F-]{4}){3}-[0-9a-fA-F-]{12})",
            "notification-detail",
            ("GET",),
        ),
        (
            "/api/v1/notifications/([0-9a-fA-F-]{8}(?:-[0-9a-fA-F-]{4}){3}-[0-9a-fA-F-]{12})/read",
            "notification-read",
            ("POST",),
        ),
        (
            "/api/v1/notifications/([0-9a-fA-F-]{8}(?:-[0-9a-fA-F-]{4}){3}-[0-9a-fA-F-]{12})/accept",
            "notification-accept",
            ("POST",),
        ),
        ("/api/v1/admin/users", "users", ("GET", "POST")),
        ("/api/v1/admin/users/([0-9a-fA-F-]{36})/reset-link", "reset-link", ("POST",)),
        ("/api/v1/admin/users/([0-9a-fA-F-]{36})/sessions/revoke", "revoke-user", ("POST",)),
        ("/api/v1/admin/users/([0-9a-fA-F-]{36})", "user", ("PATCH",)),
        ("/api/v1/health/ready", "health", ("GET",)),
        ("/api/v1/health/live", "live", ("GET",)),
        ("/api/v1/auth/invitations/accept", "accept-invitation", ("POST",)),
        ("/api/v1/workspaces", "workspaces", ("GET", "POST")),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/members", "members", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/members/([0-9a-fA-F-]{36})",
            "member",
            ("PUT", "DELETE"),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/invitations", "invitations", ("POST", "GET")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/invitations/([0-9a-fA-F-]{36})",
            "invitation",
            ("DELETE",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})", "workspace", ("GET", "PATCH", "DELETE")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/dataset-copies",
            "dataset-copies",
            ("GET", "POST"),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/resources", "resources", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})",
            "resource",
            ("GET", "PATCH"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/http-preview",
            "http-preview",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/draft",
            "draft",
            ("GET", "PUT"),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/validation-preview",
            "validation-preview",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/validate",
            "validate",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/publish",
            "publish",
            ("POST",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/versions",
            "versions",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/dependents",
            "dependents",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/"
            "versions/([0-9a-fA-F-]{36})/compiled-source/files",
            "compiled-files",
            ("GET",),
        ),
        (
            (
                "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/versions/([0-9a-fA-F-]{36})/compile"
                "d-source"
            ),
            "compiled-source",
            ("GET",),
        ),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/resources/([0-9a-fA-F-]{36})/versions/([0-9a-fA-F-]{36})",
            "version",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/jobs/([0-9a-fA-F-]{36})", "job", ("GET",)),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/jobs/([0-9a-fA-F-]{36})/validation-receipt",
            "validation-receipt",
            ("GET",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/credentials", "credentials", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/credentials/([A-Za-z_][A-Za-z0-9_-]{0,159})/versions",
            "credential-versions",
            ("POST",),
        ),
        (
            (
                "/api/v1/workspaces/([0-9a-fA-F-]{36})/credentials/([A-Za-z_][A-Za-z0-9_-]{0,"
                "159})/versions/([0-9a-fA-F-]{36})/revoke"
            ),
            "credential-revoke",
            ("POST",),
        ),
        (
            "/api/v1/runtime/attempts/([0-9a-fA-F-]{36})/credentials/resolve",
            "credential-resolve",
            ("POST",),
        ),
        ("/api/v1/workspaces/([0-9a-fA-F-]{36})/auth-adapters", "auth-adapters", ("GET", "POST")),
        (
            "/api/v1/workspaces/([0-9a-fA-F-]{36})/auth-adapters/([0-9a-fA-F-]{36})/revoke",
            "auth-adapter-revoke",
            ("POST",),
        ),
    ]


def application_components(
    settings: Settings, db: Database, delivery: Delivery | None = None
) -> dict[str, Any]:
    """Assemble production static preflight, authentication, and application lifecycle services."""
    published_site = load_published_site(settings)
    delivery = delivery or (SMTPDelivery(settings) if settings.smtp_host else None)
    return {
        "published_site": published_site,
        "readiness_monitor": ReadinessMonitor(settings, db, published_site),
        "mail_delivery": delivery,
        "reset_dispatcher": ResetDispatcher(settings, delivery),
        "notification_watcher": NotificationWatcher(orm_alias(settings)),
        "table_query_sweeper": TableQuerySweeper(settings),
        "employee_oauth_verifier": (
            OAuthVerifier(settings.employee_oauth) if settings.employee_oauth else None
        ),
        "mcp_approval_bindings": configured_approval_bindings(settings),
    }
