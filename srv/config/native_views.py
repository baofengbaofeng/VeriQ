"""Bind the actual control-plane routes after Django finishes model registration, keeping the database connection.

Authentication source, and response finishing tasks per instance.
"""

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from logging import ERROR
from threading import Event
from typing import Any

from django.core.handlers.asgi import ASGIRequest
from django.http import HttpResponseBase
from rest_framework.response import Response

from srv.accounts.account_drf import account_views
from srv.accounts.auth_drf import auth_views
from srv.agent.agent_history_drf import agent_history_views
from srv.agent.agent_session_drf import agent_session_views
from srv.agent.agent_task_drf import agent_task_views
from srv.agent.agent_turn_drf import agent_turn_views
from srv.ai.ai_generation_drf import ai_generation_views
from srv.ai.ai_history_drf import ai_history_views
from srv.ai.ai_provider_drf import ai_provider_views
from srv.bundles.bundle_metadata_drf import bundle_metadata_views
from srv.config.published_http import routing_error
from srv.config.settings import Settings
from srv.core.log import log
from srv.credentials.credential_drf import credential_views
from srv.devices.device_drf import device_views
from srv.devices.enrollment_drf import enrollment_views
from srv.devices.runtime_drf import runtime_views
from srv.examples.examples_drf import example_views
from srv.execution.attempt_drf import attempt_views
from srv.execution.capacity_drf import capacity_views
from srv.execution.claim_drf import claim_views
from srv.execution.compiled_source_drf import compiled_source_views
from srv.execution.execution_plan_drf import execution_plan_views
from srv.execution.lease_maintenance_drf import lease_maintenance_views
from srv.execution.maintenance_drf import maintenance_views
from srv.execution.run_cancel_drf import run_cancel_views
from srv.execution.run_dispatch_drf import run_dispatch_views
from srv.execution.run_drf import run_views
from srv.execution.runtime_completion_drf import runtime_completion_views
from srv.mcp_api.review_drf import mcp_review_views
from srv.notifications.notification_drf import notification_views
from srv.operations.admin_drf import admin_views
from srv.operations.audit_context import UNATTRIBUTED, audit_request
from srv.operations.audit_contract import PROBE_ACTIONS
from srv.operations.audit_drf import audit_views
from srv.operations.health_drf import health_views
from srv.operations.operation_audit import http_operation_event
from srv.operations.operations_drf import operations_views
from srv.operations.services.operation_audit import record_operation_audit
from srv.persistence.db import Database
from srv.quality.quality_drf import quality_views
from srv.quality.evidence_drf import evidence_views
from srv.reports.ci_report_drf import ci_report_views
from srv.reports.report_drf import report_views
from srv.reports.report_evidence_drf import report_evidence_views
from srv.reports.report_stream_drf import report_stream_views
from srv.reports.runtime_upload_drf import runtime_upload_views
from srv.resources.datasets.dataset_copy_drf import dataset_copy_views
from srv.resources.datasets.http_preview_drf import http_preview_views
from srv.resources.datasets.runtime_dataset_drf import runtime_dataset_views
from srv.resources.resource_collection_drf import resource_collection_views
from srv.resources.requirement_document_drf import requirement_document_views
from srv.resources.resource_drf import resource_views
from srv.resources.resource_job_drf import resource_job_views
from srv.resources.resource_publish_drf import resource_publish_views
from srv.resources.version_option_drf import version_option_views
from srv.table_queries.table_query_drf import table_query_views
from srv.persistence.django_orm import orm_alias
from srv.transport.native_control import (
    NativeAPIView,
    NativeOperation,
    NativeServices,
    respond_native,
)
from srv.workspaces.control_routers import workspace_router_views
from srv.workspaces.service_account_drf import service_account_views


@dataclass
class NativeViews:
    """Store the database, authorization, and callbacks independent to each control-plane instance.

    A write already started can finish settlement on the original instance after the client leaves.
    """

    settings: Settings
    database: Database
    components: dict[str, Any]
    alias: str
    active_tasks: set[asyncio.Task[Any]]
    callbacks: dict[tuple[str, str], Callable[..., Response]]

    def verify_operations(self, registered: list[tuple[str, str, tuple[str, ...]]]) -> None:
        """Compare the full set of registered operations with native callbacks before ASGI starts listening.

        A missing implementation or a method outside the registered range stops startup.
        """
        expected = {(action, method) for _, action, methods in registered for method in methods}
        if expected != self.callbacks.keys():
            missing = ", ".join(
                f"{action} {method}" for action, method in sorted(expected - self.callbacks.keys())
            )
            unknown = ", ".join(
                f"{action} {method}" for action, method in sorted(self.callbacks.keys() - expected)
            )
            raise RuntimeError(
                f"Control operations mismatch. Missing: {missing}. Unknown: {unknown}."
            )

    def _producer_done(self, task: asyncio.Task[Any]) -> None:
        self.active_tasks.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            log("_undef", "control.response_failed", level=ERROR, error_type=type(error).__name__)

    def operation_route(self, action: str, methods: tuple[str, ...]) -> Callable[..., Any]:
        """Bind the native handler as an ASGI callback, reusing the body limit and rejection audit.

        Ensuring a started transaction settles with the original request identity.
        """
        views = {method: self.callbacks[action, method] for method in methods}

        def body_limit(method: str) -> int:
            view = views.get(method)
            return int(getattr(getattr(view, "cls", None), "body_limit", NativeAPIView.body_limit))

        async def registered_view(request: ASGIRequest, *parts: str) -> HttpResponseBase:
            view = views.get(request.method)
            if view is None:
                response = routing_error(request, status=405)
                response["Allow"] = ", ".join(methods)
                if action not in PROBE_ACTIONS:
                    with audit_request():
                        await record_operation_audit(
                            self.database,
                            http_operation_event(
                                request_id=response["X-Request-Id"],
                                actor=UNATTRIBUTED,
                                operation=action,
                                method=request.method,
                                status=405,
                                workspace_id=None,
                                oauth=False,
                            ),
                        )
                return response
            view_class = getattr(view, "cls", None)
            delivery_aborted = (
                Event() if getattr(view_class, "audit_aborted_request", False) else None
            )
            response_task = respond_native(
                request,
                NativeOperation(action, view, parts),
                NativeServices(
                    self.settings,
                    self.database,
                    self.alias,
                    self.components["employee_oauth_verifier"],
                    self.components["mail_delivery"],
                ),
                delivery_aborted=delivery_aborted,
            )
            lock_on_read = getattr(view_class, "lock_installation_on_read", False)
            lock_on_write = getattr(view_class, "lock_installation_on_write", True)
            if (request.method == "GET" and not lock_on_read) or not lock_on_write:
                return await response_task
            job = asyncio.create_task(response_task)
            self.active_tasks.add(job)
            job.add_done_callback(self._producer_done)
            try:
                return await asyncio.shield(job)
            except asyncio.CancelledError:
                if delivery_aborted is not None:
                    delivery_aborted.set()
                raise

        # Django registers a callable; ASGI request reading and contract validation obtain trusted metadata for the
        # current route from object attributes.
        setattr(registered_view, "methods", frozenset(methods))
        setattr(registered_view, "native_methods", frozenset(views))
        setattr(registered_view, "action", action)
        setattr(registered_view, "body_limit", body_limit)
        return registered_view


def build_native_views(
    settings: Settings,
    db: Database,
    components: dict[str, Any],
    active_tasks: set[asyncio.Task[Any]],
) -> NativeViews:
    """Construct native views and instance dependencies from already-registered Django models.

    Background notification reading uses the same database alias as the current control plane.
    """
    alias = orm_alias(settings)
    watcher = components["notification_watcher"]
    callbacks = {
        **account_views(secure_cookie=settings.environment == "production"),
        **admin_views(settings),
        **agent_history_views(settings, components["employee_oauth_verifier"]),
        **agent_session_views(settings),
        **agent_task_views(settings),
        **agent_turn_views(settings, db, components["employee_oauth_verifier"], active_tasks),
        **ai_generation_views(settings, components["employee_oauth_verifier"]),
        **ai_history_views(settings),
        **ai_provider_views(settings),
        **attempt_views(),
        **audit_views(),
        **workspace_router_views(),
        **auth_views(settings, components["reset_dispatcher"]),
        **bundle_metadata_views(settings.bundle_issuer_path),
        **capacity_views(),
        **ci_report_views(),
        **claim_views(settings, db),
        **compiled_source_views(),
        **credential_views(settings),
        **dataset_copy_views(settings),
        **device_views(),
        **enrollment_views(),
        **example_views(),
        **evidence_views(settings, components["employee_oauth_verifier"]),
        **execution_plan_views(),
        **health_views(monitor=components["readiness_monitor"], site=components["published_site"]),
        **http_preview_views(settings),
        **lease_maintenance_views(settings),
        **maintenance_views(settings),
        **operations_views(),
        **quality_views(settings, components["employee_oauth_verifier"]),
        **mcp_review_views(components["mcp_approval_bindings"]),
        **report_views(),
        **report_evidence_views(settings, components["employee_oauth_verifier"]),
        **report_stream_views(settings, components["employee_oauth_verifier"]),
        **resource_collection_views(),
        **requirement_document_views(settings, components["employee_oauth_verifier"]),
        **resource_views(settings, db),
        **resource_job_views(),
        **resource_publish_views(settings),
        **run_cancel_views(),
        **run_views(),
        **run_dispatch_views(db),
        **runtime_views(),
        **runtime_completion_views(settings),
        **runtime_dataset_views(settings),
        **runtime_upload_views(settings),
        **service_account_views(),
        **table_query_views(),
        **version_option_views(),
        **notification_views(
            signing_key=settings.signing_key.get_secret_value(),
            watcher=watcher,
            verifier=components["employee_oauth_verifier"],
        ),
    }

    return NativeViews(settings, db, components, alias, active_tasks, callbacks)
