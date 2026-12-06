"""Recheck report stream identity in an independent snapshot and send changes by signed watermark."""

import asyncio
import json
from collections.abc import AsyncGenerator, Callable
from typing import Any

from asgiref.sync import sync_to_async
from django.db import DatabaseError, connections, transaction
from django.db.models import (
    Aggregate,
    BinaryField,
    Case,
    CharField,
    Count,
    DateTimeField,
    Exists,
    F,
    Func,
    IntegerField,
    OuterRef,
    QuerySet,
    Subquery,
    Value,
    When,
)
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.oauth import OAuthVerifier
from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.log import log
from srv.core.logging_context import current_trace, use_trace
from srv.core.problem import Problem
from srv.execution.models import JobRow
from srv.execution.native_run_access import authorized_run
from srv.execution.services.runs import run_representation
from srv.reports.models import ArtifactRow, AttemptUploadRow, OfflineImportUploadRow
from srv.reports.services.attempt_evidence_orm import attempt_history
from srv.reports.services.report_stream import (
    ReportStreamState,
    decode_cursor,
    encode_cursor,
    report_frame,
)
from srv.reports.services.run_report_orm import RunReport
from srv.transport.native_control import (
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.serializers import RequestSerializer
from srv.transport.stream_transport import NativeStreamResponse


class _StreamRequest(RequestSerializer[dict[str, Any]]):
    cursor = serializers.CharField(
        required=False, max_length=230000, allow_blank=True, trim_whitespace=False
    )
    projection = serializers.ChoiceField(choices=("header",), required=False)


# Django aggregate expressions compile through SQL functions; the base combinator's reverse
# bitwise-operation abstract method does not participate in that call path.
# pylint: disable-next=abstract-method
class _BitXor(Aggregate):
    """Aggregate authorized fact digests with MySQL BIT_XOR.

    The query uses SQL aggregation semantics directly and never executes reverse Python bitwise
    operations.
    """

    function = "BIT_XOR"
    output_field = BinaryField()


def _digest(expression: str | Func) -> Func:
    return Func(expression, Value(256), function="SHA2", output_field=CharField())


def _expiry() -> Case:
    return Case(When(has_expired_at=True, then=F("expired_at")), output_field=DateTimeField())


def _evidence_revision(
    report: RunReport, uploads: QuerySet[AttemptUploadRow] | QuerySet[OfflineImportUploadRow]
) -> dict[str, Any]:
    artifact = (
        ArtifactRow.objects.using(report.alias)
        .filter(workspace_id=report.workspace.business_id, sha256=OuterRef("sha256"))
        .annotate(expires=_expiry())
    )
    changes = Func(
        F("business_id"),
        _expiry(),
        Subquery(artifact.values("expires")[:1]),
        function="JSON_ARRAY",
    )
    row_digest = Func(_digest(changes), function="UNHEX", output_field=BinaryField())
    return uploads.filter(Exists(artifact)).aggregate(count=Count("id"), digest=_BitXor(row_digest))


def _observe(report: RunReport) -> ReportStreamState:
    """Idle rounds load only stable IDs, event positions, state, digests, and current eligibility."""
    run = report.run
    cases = list(
        report.cases.annotate(provenance_hash=_digest("provenance"))
        .order_by("business_id")
        .values_list("business_id", "case_version_id", "state", "outcome_value", "provenance_hash")[
            :1001
        ]
    )
    inputs = (run_representation(run.business_id, run), cases)
    if run.source == "OFFLINE_IMPORT":
        imported = (
            report.imports.annotate(
                declarations_hash=_digest("declared"), verified_hash=_digest("verified")
            )
            .values_list(
                "business_id",
                "bundle_id",
                "local_run_id",
                "declarations_hash",
                "verified_hash",
                "created_at",
            )
            .get()
        )
        attempts = list(
            report.offline_attempts()
            .annotate(
                sequence=Cast(KeyTextTransform("lastSequence", "document"), IntegerField()),
                facts_hash=_digest("facts"),
            )
            .order_by("business_id")
            .values_list(
                "business_id",
                "sequence",
                "case_execution_id",
                "attempt_no",
                "outcome",
                "facts_hash",
            )
        )
        uploads = OfflineImportUploadRow.objects.using(report.alias).filter(
            workspace_id=run.workspace_id,
            bundle_id=imported[1],
            local_run_id=imported[2],
            state="COMPLETE",
        )
        return ReportStreamState(
            (*inputs, imported, attempts, _evidence_revision(report, uploads)),
            {row[0]: row[1] for row in attempts},
            {},
        )

    attempts = list(
        report.online_attempts(report.jobs)
        .annotate(facts_hash=_digest("facts"), provenance_hash=_digest("execution_provenance"))
        .order_by("business_id")
        .values_list(
            "business_id",
            "last_sequence",
            "job_id",
            "runtime_id",
            "attempt_no",
            "phase",
            "outcome_value",
            "activated_at_value",
            "finished_at_value",
            "created_at",
            "facts_hash",
            "provenance_hash",
        )[:2001]
    )
    known = {row[0]: row[1] for row in attempts}
    authorities = report.observe_authorities([(row[2], row[3]) for row in attempts])
    cleanups = list(
        JobRow.objects.using(report.alias)
        .filter(
            workspace_id=run.workspace_id,
            kind="CLEANUP",
            has_origin_attempt_id=True,
            origin_attempt_id__in=known,
        )
        .order_by("business_id")
        .values_list("business_id", "origin_attempt_id", "state", "outcome_value")
    )
    evidence = (
        _evidence_revision(
            report,
            AttemptUploadRow.objects.using(report.alias).filter(
                workspace_id=run.workspace_id,
                complete=True,
                attempt_id__in=known,
            ),
        )
        if known
        else None
    )
    return ReportStreamState((*inputs, attempts, cleanups, evidence), known, authorities)


def _new_events(
    report: RunReport, config: Settings, positions: dict[str, int], observed: ReportStreamState
) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    remaining_bytes = 1024 * 1024
    for attempt_id, sequence in observed.known.items():
        offset = positions.get(attempt_id, 0)
        if sequence <= offset:
            continue
        page = attempt_history(
            report.alias,
            config,
            report.workspace,
            attempt_id,
            offset,
            limit=100 - len(events),
            byte_budget=remaining_bytes,
        )
        events.extend(page["items"])
        remaining_bytes -= sum(len(canonical_bytes(event)) for event in page["items"])
        positions[attempt_id] = page["nextSequence"]
        if len(events) >= 100 or remaining_bytes <= 0:
            break
    return events


# The stream failure and revocation probes inject a poller with this positional interface.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def _poll(
    request: Request,
    config: Settings,
    workspace_id: str,
    run_id: str,
    positions: dict[str, int],
    previous: ReportStreamState | None,
    cursor: str | None,
    header: bool,
) -> tuple[ReportStreamState, str]:
    selection = authorized_run(request, workspace_id, run_id)
    report = RunReport(native_state(request).alias, *selection)
    observed = _observe(report)
    if header:
        if observed == previous:
            return observed, ": keepalive\n\n"
        summary = json.dumps(report.header(), separators=(",", ":"))
        return observed, f"event: header\ndata: {summary}\n\n"

    binding = {
        "workspaceId": workspace_id,
        "runId": run_id,
        "userId": native_employee(request).business_id,
    }
    secret = config.signing_key.get_secret_value()
    if previous is None and cursor:
        positions.update(decode_cursor(secret, binding, cursor, observed.known))
    events = _new_events(report, config, positions, observed)
    if not events and observed == previous:
        return observed, ": keepalive\n\n"
    return observed, report_frame(encode_cursor(secret, binding, positions), events, report.full())


class _ReportStream(NativeAPIView):
    body_limit = 256 * 1024
    lock_installation_on_write = False
    config: Settings | None = None
    verifier: OAuthVerifier | None = None

    def post(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Build the event stream from the authorized initial report and cursor.

        Later polls revalidate the same employee; revocation is announced with an event and delivery
        ends.
        """
        data = self.body(request, "ReportStreamRequest", _StreamRequest)
        config = self.config
        assert config is not None
        state = native_state(request)
        cursor = data.get("cursor")
        header = data.get("projection") == "header"
        positions: dict[str, int] = {}
        person = native_employee(request).business_id
        first, frame = _poll(request, config, workspace_id, run_id, positions, None, cursor, header)

        @sync_to_async
        def next_snapshot(previous: ReportStreamState) -> tuple[ReportStreamState, str]:
            try:
                with transaction.atomic(using=state.alias):
                    employee, _ = EmployeeAuthentication().authenticate(request)
                    if employee.business_id != person:
                        raise Problem(
                            401, "AUTHENTICATION_REQUIRED", "Employee authorization has ended"
                        )
                    return _poll(
                        request, config, workspace_id, run_id, positions, previous, None, header
                    )
            finally:
                connections[state.alias].close()

        async def start() -> NativeStreamResponse:
            trace = current_trace()
            assert trace is not None

            async def frames() -> AsyncGenerator[bytes, None]:
                yield frame.encode()
                previous = first
                try:
                    while True:
                        await asyncio.sleep(1)
                        with use_trace(trace):
                            if state.oauth_identity is not None:
                                verifier = self.verifier
                                assert verifier is not None
                                identity = await verifier.verify(request.headers["Authorization"])
                                if identity != state.oauth_identity:
                                    raise Problem(
                                        401, "OAUTH_TOKEN_INVALID", "Employee authorization changed"
                                    )
                            previous, payload = await next_snapshot(previous)
                        yield payload.encode()
                except Problem as problem:
                    stream.outcome = problem.status
                    detail = json.dumps({"code": problem.code})
                    yield f"event: authorization\ndata: {detail}\n\n".encode()
                except DatabaseError as error:
                    stream.outcome = 500
                    with use_trace(trace):
                        log("_undef", "request.error", error_type=type(error).__name__)
                    raise RuntimeError("Report stream polling failed") from None

            stream = NativeStreamResponse(frames(), lambda: None)
            stream["Content-Type"] = "text/event-stream"
            return stream

        state.after_commit = start
        return Response()


def report_stream_views(
    config: Settings, verifier: OAuthVerifier | None
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Provide the report event stream entry point for production routes.

    Service configuration and the current authorization verifier bind to the same view that handles
    signed breakpoints and projection selection.
    """
    return {("report-stream", "POST"): _ReportStream.as_view(config=config, verifier=verifier)}
