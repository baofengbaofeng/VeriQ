"""Native model generation endpoints share context, redaction, and cost rules with the model service."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from hashlib import sha256
from typing import Any

from asgiref.sync import async_to_sync, sync_to_async
from django.db import connections, transaction
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.oauth import OAuthVerifier
from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.ai.providers import DraftContext, ModelReply, ProviderGateway
from srv.ai.services.ai import (
    AGENT_PURPOSE,
    GenerationVersion,
    GenerationSources,
    build_generation_context,
    check_generation_output,
    generation_record_data,
    generation_representation,
    settled_model_usage,
)
from srv.ai.services.ai_endpoints import endpoint_allowed, require_endpoint
from srv.ai.services.budget import micros
from srv.ai.services.provider_orm import (
    enabled_model_provider,
    model_provider_key,
    reserve_model_usage,
)
from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.native_run_access import authorized_run
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import lock_native_installation
from srv.reports.services.attempt_evidence_orm import attempt_history
from srv.reports.services.run_report_orm import RunReport
from srv.resources.models import ResourceVersionRow
from srv.resources.native_drafts import workspace_resource, workspace_resource_draft
from srv.transport.native_control import (
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


class _GenerationRequest(RequestSerializer[dict[str, Any]]):
    requestId = serializers.CharField(trim_whitespace=False)
    providerId = serializers.CharField(trim_whitespace=False)
    purpose = serializers.CharField(trim_whitespace=False)
    prompt = serializers.CharField(trim_whitespace=False)
    resourceId = serializers.CharField(required=False, trim_whitespace=False)
    runId = serializers.CharField(required=False, trim_whitespace=False)
    openapi = serializers.DictField(required=False)
    versionIds = serializers.ListField(
        child=serializers.CharField(trim_whitespace=False), required=False
    )
    contextHash = serializers.CharField(required=False, trim_whitespace=False)

    def get_fields(self) -> dict[str, serializers.Field[Any, Any, Any, Any]]:
        return {
            **super().get_fields(),
            "data": serializers.JSONField(required=False, allow_null=True),
        }


class _ConnectionRequest(RequestSerializer[dict[str, Any]]):
    requestId = serializers.CharField(trim_whitespace=False)


def _request_hash(data: dict[str, Any]) -> str:
    try:
        return sha256(canonical_bytes(data)).hexdigest()
    except (ValueError, RecursionError):
        raise Problem(400, "INVALID_REQUEST", "Request must contain portable finite JSON") from None


def _context(
    request: Request,
    settings: Settings,
    workspace_id: str,
    data: dict[str, Any],
    provider: AiProviderRow,
) -> tuple[dict[str, Any], DraftContext]:
    state = native_state(request)

    def candidate(identifier: str) -> tuple[dict[str, Any], int]:
        resource = workspace_resource(request, workspace_id, identifier)
        if resource.kind != "CASE" or resource.status == "ARCHIVED":
            raise Problem(422, "AI_SOURCE_KIND", "Only an active CASE can be a draft target")
        draft = workspace_resource_draft(request, workspace_id, resource.business_id)
        return draft.document_json, draft.revision

    def published(identifier: str) -> GenerationVersion:
        version = (
            ResourceVersionRow.objects.using(state.alias)
            .filter(
                workspace_id=workspace_id,
                business_id=identifier,
            )
            .first()
        )
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        resource = workspace_resource(request, workspace_id, version.resource_id)
        return GenerationVersion(
            resource.business_id,
            resource.kind,
            resource.status,
            version.document_json,
            version.sha256,
        )

    def report_input(identifier: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        workspace, run = authorized_run(request, workspace_id, identifier)
        service = RunReport(native_state(request).alias, workspace, run)
        report = service.full()
        attempts = (
            service.offline_attempts()
            if run.source == "OFFLINE_IMPORT"
            else service.online_attempts(service.jobs)
        )
        ids = attempts.order_by("business_id").values_list("business_id", flat=True)[:10]
        events = []
        for attempt in ids:
            projection = attempt_history(state.alias, settings, workspace, attempt, 0, 30, 8192)
            events.append(
                {
                    "attemptId": attempt,
                    "events": projection["items"],
                    "hasMore": projection["hasMore"],
                }
            )
        return report, events

    return async_to_sync(build_generation_context)(
        data,
        provider.config,
        GenerationSources(
            candidate=sync_to_async(candidate),
            published=sync_to_async(published),
            report_input=sync_to_async(report_input),
            load_key=sync_to_async(lambda: model_provider_key(settings, provider)),
        ),
    )


class GenerationContext(NativeAPIView):
    """Compute only the current request's redacted context and budget.

    No cost is reserved and no model is called.
    """

    configuration: Settings | None = None
    body_limit = 128 * 1024

    def post(self, request: Request, workspace_id: str) -> Response:
        """Validate the proposed generation input and return the bounded provider context."""
        assert self.configuration is not None
        data = self.body(request, "GenerationRequest", _GenerationRequest)
        _request_hash(data)
        authorize_workspace(request, workspace_id, Permission.EDIT)
        state = native_state(request)
        provider = enabled_model_provider(
            state.alias, workspace_id, data["providerId"], self.configuration
        )
        result, _ = _context(request, self.configuration, workspace_id, data, provider)
        return Response({key: value for key, value in result.items() if not key.startswith("_")})


def _representation(
    row: AiGenerationRow, provider: AiProviderRow, settings: Settings
) -> dict[str, Any]:
    reveal = (
        provider.enabled
        and provider.revision == row.data.get("providerRevision")
        and endpoint_allowed(settings, provider.config.get("baseURL"))
    )
    return generation_representation(
        row.business_id, row, row.cost_micros if row.has_cost_micros else None, reveal=reveal
    )


def _revalidate_sources(request: Request, workspace_id: str, data: dict[str, Any]) -> None:
    alias = native_state(request).alias
    if resource_id := data.get("resourceId"):
        resource = workspace_resource(request, workspace_id, resource_id)
        draft = workspace_resource_draft(request, workspace_id, resource_id)
        if resource.status == "ARCHIVED" or draft.revision != data["revision"]:
            raise Problem(409, "AI_CONTEXT_CHANGED", "Target draft changed")
    selected_ids = set(data["selectedVersionIds"])
    sources = ResourceVersionRow.objects.using(alias).filter(
        workspace_id=workspace_id, business_id__in=selected_ids
    )
    found = set()
    for version_id, resource_id in sources.values_list("business_id", "resource_id"):
        resource = workspace_resource(request, workspace_id, resource_id)
        if resource.status == "ARCHIVED":
            raise Problem(409, "AI_CONTEXT_CHANGED", "Selected resource changed")
        found.add(version_id)
    if found != selected_ids:
        raise Problem(409, "AI_CONTEXT_CHANGED", "Selected version is unavailable")


@dataclass
class _ModelOutcome:
    """Distinguish provider failure from a refused outbound request when settling the held budget."""

    reply: ModelReply | None = field(default=None, repr=False)
    error: str | None = None
    refusal: Problem | None = None


@dataclass(frozen=True)
class _ReservedGeneration:
    """Carry the frozen provider request between reservation, network I/O and settlement."""

    generation_id: str
    provider_id: str
    purpose: str
    config: dict[str, Any] = field(repr=False)
    key: str = field(repr=False)
    context: DraftContext = field(repr=False)

    async def invoke(self, settings: Settings) -> _ModelOutcome:
        """Call the permitted provider outside the database transaction."""
        outcome = _ModelOutcome()
        try:
            require_endpoint(settings, self.config.get("baseURL"))
        except Problem as problem:
            outcome.refusal = problem
        else:
            try:
                outcome.reply = await asyncio.wait_for(
                    ProviderGateway(self.config, self.key).generate(self.context), timeout=35
                )
            # Third-party adapter failures settle the existing hold without exposing upstream details.
            except Exception:  # pylint: disable=broad-exception-caught
                outcome.error = "AI_PROVIDER_ERROR"
        return outcome


def _settlement_provider(
    alias: str, workspace_id: str, provider_id: str, row: AiGenerationRow
) -> AiProviderRow:
    current = (
        AiProviderRow.objects.using(alias)
        .filter(workspace_id=workspace_id, business_id=provider_id, deleted=False)
        .first()
    )
    if current is None:
        raise Problem(404, "AI_PROVIDER_NOT_FOUND", "Provider not found")
    if not current.enabled:
        raise Problem(409, "AI_PROVIDER_DISABLED", "Provider is disabled")
    if current.revision != row.data["providerRevision"]:
        raise Problem(
            409,
            "AI_PROVIDER_CHANGED",
            "Provider changed while the call was running",
        )

    return current


class GenerateDraft(NativeAPIView):
    """Persist the budget reservation, call the model, then verify permissions in a separate transaction.

    Output and cost are recorded in that transaction.
    """

    configuration: Settings | None = None
    verifier: OAuthVerifier | None = None
    connection_test = False
    body_limit = 128 * 1024

    @property
    def _permission(self) -> Permission:
        return Permission.MANAGE_WORKSPACE if self.connection_test else Permission.EDIT

    @property
    def _status(self) -> int:
        return 200 if self.connection_test else 201

    def post(self, request: Request, workspace_id: str, item_id: str | None = None) -> Response:
        """Reserve the attempt in this transaction and settle after the external model call."""
        settings = self.configuration
        assert settings is not None
        if self.connection_test:
            data = {
                **self.body(request, "AiConnectionRequest", _ConnectionRequest),
                "providerId": item_id,
                "purpose": "BOUNDARY_SUGGESTION",
                "prompt": 'Connection test. Return {"suggestions":[],"basis":"connection test"}.',
            }
        else:
            data = self.body(request, "GenerationRequest", _GenerationRequest)
        call = self._reserve(request, workspace_id, data)
        if isinstance(call, Response):
            return call
        response = Response(status=self._status)
        state = native_state(request)

        async def generate() -> None:
            outcome = await call.invoke(settings)
            denied = None
            if state.oauth_identity is not None:
                assert self.verifier is not None
                try:
                    identity = await self.verifier.verify(request.headers["Authorization"])
                    if identity != state.oauth_identity:
                        raise Problem(401, "OAUTH_TOKEN_INVALID", "Employee authorization changed")
                except Problem as problem:
                    denied = problem
            result = await sync_to_async(self._settle)(request, workspace_id, call, outcome, denied)
            # Propagate a failed delivery only after committing the original attempt's accounting.
            if isinstance(result, Problem):
                raise result
            response.data = result
            if outcome.refusal is not None:
                raise outcome.refusal

        state.after_commit = generate
        return response

    def _reserve(
        self, request: Request, workspace_id: str, data: dict[str, Any]
    ) -> _ReservedGeneration | Response:
        settings = self.configuration
        assert settings is not None
        request_hash = _request_hash(data)
        workspace = authorize_workspace(request, workspace_id, self._permission, write=True)
        state = native_state(request)
        rows = AiGenerationRow.objects.using(state.alias).filter(workspace_id=workspace_id)
        provider = enabled_model_provider(state.alias, workspace_id, data["providerId"], settings)
        existing = rows.filter(request_id=data["requestId"]).first()
        if existing is not None and (
            existing.purpose == AGENT_PURPOSE or existing.request_hash != request_hash
        ):
            raise Problem(
                409, "IDEMPOTENCY_CONFLICT", "Request id already represents different input"
            )
        preview, context = _context(request, settings, workspace_id, data, provider)
        if existing is not None:
            return Response(_representation(existing, provider, settings), status=self._status)
        if data.get("contextHash") and data["contextHash"] != preview["contextHash"]:
            raise Problem(409, "AI_CONTEXT_CHANGED", "Preview context changed; review it again")

        reserved = reserve_model_usage(
            state.alias,
            provider,
            native_employee(request).business_id,
            actor=state.actor,
            request_id=data["requestId"],
            request_hash=request_hash,
            purpose="CONNECTION_TEST" if self.connection_test else data["purpose"],
            reserve=micros(preview["reservedUsd"]),
            data=generation_record_data(data, preview, provider.revision, provider.config),
        )
        record_workspace_audit(request, workspace, "ai.request_reserved", reserved.business_id)
        key = model_provider_key(settings, provider)
        return _ReservedGeneration(
            reserved.business_id,
            provider.business_id,
            data["purpose"],
            dict(provider.config),
            key,
            context,
        )

    def _settle(
        self,
        request: Request,
        workspace_id: str,
        call: _ReservedGeneration,
        outcome: _ModelOutcome,
        denied: Problem | None,
    ) -> dict[str, Any] | Problem:
        """Recheck delivery under the lock, even though billing belongs to the original attempt."""
        settings = self.configuration
        assert settings is not None
        alias = native_state(request).alias
        try:
            with transaction.atomic(using=alias):
                lock_native_installation(alias)
                row = (
                    AiGenerationRow.objects.using(alias)
                    .select_for_update()
                    .filter(
                        workspace_id=workspace_id,
                        business_id=call.generation_id,
                        provider_id=call.provider_id,
                    )
                    .first()
                )
                if row is None:
                    raise Problem(404, "AI_GENERATION_NOT_FOUND", "Generation not found")
                if row.data.get("metadataExpiredAt"):
                    raise Problem(
                        410,
                        "AI_GENERATION_EXPIRED",
                        "Generation metadata retention has expired",
                    )
                current = None
                if denied is None:
                    try:
                        EmployeeAuthentication().authenticate(request)
                        authorize_workspace(request, workspace_id, self._permission, write=True)
                        current = _settlement_provider(alias, workspace_id, call.provider_id, row)
                    except Problem as problem:
                        denied = problem
                if row.status in {"RUNNING", "CANCELLED"} and not row.has_cost_micros:
                    self._record_outcome(request, row, call, outcome, current)
                if denied is not None:
                    return denied
                assert current is not None
                return _representation(row, current, settings)
        finally:
            connections[alias].close()

    def _record_outcome(
        self,
        request: Request,
        row: AiGenerationRow,
        call: _ReservedGeneration,
        outcome: _ModelOutcome,
        current: AiProviderRow | None,
    ) -> None:
        """Only the reservation can supply billing scope and attribution after a session ends."""
        values = dict(row.data)
        cost = (
            0
            if outcome.refusal is not None
            else settled_model_usage(outcome.reply, values, call.config)
        )
        if cost is not None:
            row.cost_micros = cost
            row.has_cost_micros = True
        cancelled = row.status == "CANCELLED"
        if cancelled:
            outcome.refusal = None
            if cost is None:
                return
        elif current is None:
            row.status = "FAILED"
            values["errorCode"] = "AI_OUTPUT_WITHHELD"
        else:
            self._finish(request, call, current, values, outcome)
            row.status = "FAILED" if outcome.error else "SUCCEEDED"
        row.updated_by = row.created_by
        row.data = values
        alias = native_state(request).alias
        row.save(
            using=alias,
            update_fields=["status", "cost_micros", "has_cost_micros", "data", "updated_by"],
        )
        record_domain_audit(
            alias,
            row.updated_by,
            "ai.usage_settled" if cancelled else "ai.request_finished",
            row.business_id,
            actor_id=row.actor_id,
            workspace_id=row.workspace_id,
        )

    def _finish(
        self,
        request: Request,
        call: _ReservedGeneration,
        provider: AiProviderRow,
        values: dict[str, Any],
        outcome: _ModelOutcome,
    ) -> None:
        assert self.configuration is not None
        if outcome.reply is not None and outcome.reply.error_code:
            outcome.error = outcome.reply.error_code
        if outcome.reply is not None and not outcome.error:
            try:
                _revalidate_sources(request, provider.workspace_id, values)
            except Problem:
                outcome.error = "AI_CONTEXT_CHANGED"
        try:
            require_endpoint(self.configuration, provider.config.get("baseURL"))
        except Problem as problem:
            outcome.refusal = problem
        if outcome.refusal is not None:
            outcome.error = outcome.refusal.code
        if outcome.reply is not None and not outcome.error:
            output, diagnostics = check_generation_output(
                outcome.reply.output, call.key, call.purpose, values["selectedVersionIds"]
            )
            if diagnostics:
                values["diagnostics"] = diagnostics
                outcome.error = "AI_OUTPUT_INVALID"
            else:
                values["output"] = output
        if outcome.error:
            values["errorCode"] = outcome.error


def ai_generation_views(
    settings: Settings, verifier: OAuthVerifier | None
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register context preview and model generation handlers with installation settings."""
    return {
        ("ai-context", "POST"): GenerationContext.as_view(configuration=settings),
        ("ai-generations", "POST"): GenerateDraft.as_view(
            configuration=settings, verifier=verifier
        ),
        ("ai-connection", "POST"): GenerateDraft.as_view(
            configuration=settings, verifier=verifier, connection_test=True
        ),
    }
