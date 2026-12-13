"""Expose approved evidence configuration, correlated logs and defect context."""

from collections.abc import Callable
from typing import Any
from uuid import UUID

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.oauth import OAuthVerifier
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.persistence.django_orm import run_orm_transaction
from srv.quality.database_evidence import (
    EvidenceAccess,
    Verification,
    database_evidence,
    verify_database_evidence,
)
from srv.quality.evidence_connections import (
    KINDS,
    ConnectionTarget,
    check_connection,
    connection_page,
    connection_row,
    open_connection,
    require_current_connection,
    write_connection,
)
from srv.quality.evidence_sources import evidence_source, source_configuration, update_sources
from srv.quality.repair_context import mirror_evidence, mirror_targets, repair_context
from srv.quality.system_logs import (
    fetch_collections,
    log_page,
    plan_collections,
    save_collections,
    system_log_source_configured,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, enums
from srv.transport.serializers import RequestSerializer
from srv.workspaces.native_access import authorize_workspace
from srv.workspaces.services.access_orm import workspace_actor


class _Sources(RequestSerializer[Any]):
    revision = serializers.IntegerField(min_value=0)
    sourceRepository = serializers.DictField(allow_null=True)
    knowledgeRepository = serializers.DictField(allow_null=True)
    logSourceKey = serializers.CharField(allow_null=True, max_length=100, trim_whitespace=False)


class _Empty(RequestSerializer[Any]):
    pass


class _ConnectionWrite(RequestSerializer[Any]):
    name = serializers.CharField(trim_whitespace=False)
    kind = serializers.CharField(trim_whitespace=False)
    enabled = serializers.BooleanField()
    settings = serializers.DictField()
    secret = serializers.CharField(required=False, allow_null=True, trim_whitespace=False)


class _ConnectionUpdate(_ConnectionWrite):
    revision = serializers.IntegerField(min_value=1)


class _EvidenceView(NativeAPIView):
    configuration: Settings | None = None
    oauth_verifier: OAuthVerifier | None = None

    @property
    def installation(self) -> Settings:
        """Return the installation configuration bound during route assembly."""
        assert self.configuration is not None
        return self.configuration

    async def refresh_oauth(self, request: Request) -> None:
        """Reverify the original OAuth employee before accepting external evidence."""
        state = native_state(request)
        if state.oauth_identity is not None and self.oauth_verifier is not None:
            identity = await self.oauth_verifier.verify(request.headers["Authorization"])
            if identity.user_id != state.oauth_identity.user_id:
                raise Problem(401, "EMPLOYEE_SESSION_REQUIRED", "Employee authorization changed")
            state.oauth_identity = identity


class EvidenceSources(_EvidenceView):
    """Manage the legacy evidence source settings of one workspace."""

    def get(self, request: Request, workspace_id: str) -> Response:
        """Read the workspace source settings visible to its managers."""
        workspace = authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE)
        return Response(
            source_configuration(
                self.installation,
                evidence_source(native_state(request).alias, workspace.business_id),
            )
        )

    def put(self, request: Request, workspace_id: str) -> Response:
        """Replace source settings at the submitted revision."""
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        change = self.body(request, "EvidenceSourcesWrite", _Sources)
        return Response(
            update_sources(
                native_state(request).alias,
                self.installation,
                workspace.business_id,
                native_employee(request).business_id,
                change,
            )
        )


class EvidenceConnections(_EvidenceView):
    """Manage the workspace inventory of approved evidence connections."""

    def get(self, request: Request, workspace_id: str) -> Response:
        """Return the requested page of connection metadata."""
        workspace = authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE)
        query = DjangoQueryArguments(request.query_params)
        kinds = enums(query, "kind", set(KINDS))
        return Response(
            connection_page(
                native_state(request).alias,
                workspace.business_id,
                Page.read(query, "connections"),
                kind=kinds[0] if kinds else None,
                logs=bool(enums(query, "group", {"LOG"})),
            )
        )

    def post(self, request: Request, workspace_id: str) -> Response:
        """Create a workspace connection and record its creator."""
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        change = self.body(request, "EvidenceConnectionWrite", _ConnectionWrite)
        return Response(
            write_connection(
                native_state(request).alias,
                self.installation,
                ConnectionTarget(workspace.business_id),
                native_employee(request).business_id,
                change,
            ),
            status=201,
        )


class EvidenceConnection(_EvidenceView):
    """Update a single versioned workspace connection."""

    def put(self, request: Request, workspace_id: str, connection_id: str) -> Response:
        """Apply a revision-checked change to the selected connection."""
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        change = self.body(request, "EvidenceConnectionUpdate", _ConnectionUpdate)
        return Response(
            write_connection(
                native_state(request).alias,
                self.installation,
                ConnectionTarget(workspace.business_id, connection_id),
                native_employee(request).business_id,
                change,
            )
        )


class EvidenceConnectionCheck(_EvidenceView):
    """Check connectivity and reauthorize before returning the result."""

    lock_installation_on_write = False

    def post(self, request: Request, workspace_id: str, connection_id: str) -> Response:
        """Check the selected connection after the opening transaction commits."""
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_WORKSPACE, write=True
        )
        self.body(request, "CollectSystemLogsRequest", _Empty)
        state = native_state(request)
        connection = open_connection(
            self.installation, connection_row(state.alias, workspace.business_id, connection_id)
        )
        response = Response()

        def recheck() -> None:
            EmployeeAuthentication().authenticate(request)
            authorize_workspace(request, workspace_id, Permission.MANAGE_WORKSPACE, write=True)
            require_current_connection(state.alias, connection)

        async def check() -> None:
            result = await check_connection(self.installation, connection)
            await self.refresh_oauth(request)
            await run_orm_transaction(state.alias, recheck, read_committed=True)
            response.data = result

        state.after_commit = check
        return response


class RunSystemLogs(_EvidenceView):
    """Read retained log evidence for a workspace run."""

    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Return a page of authorized run log events."""
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "logs")
        levels = args.get_query_arguments("levels", strip=False)
        if len(levels) > 100 or any(
            not 1 <= len(level) <= 16 or level != level.strip() for level in levels
        ):
            raise Problem(400, "INVALID_FILTER", "Invalid system log levels")
        alias = native_state(request).alias
        identifier = workspace.business_id
        logs = log_page(
            alias,
            self.installation,
            identifier,
            run_id,
            page,
            levels=tuple(dict.fromkeys(levels)),
            include_levels=True,
        )
        logs["sourceConfigured"] = system_log_source_configured(
            alias, self.installation, identifier, evidence_source(alias, identifier)
        )
        return Response(logs)


class CollectRunSystemLogs(_EvidenceView):
    """Collect additional logs for the exact online run."""

    lock_installation_on_write = False

    def post(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Recheck execution permission before saving the fetched events."""
        workspace = authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        self.body(request, "CollectSystemLogsRequest", _Empty)
        state = native_state(request)
        selection = plan_collections(state.alias, self.installation, workspace.business_id, run_id)
        employee_id = native_employee(request).business_id
        response = Response()

        async def collect() -> None:
            results = await fetch_collections(self.installation, selection)
            await self.refresh_oauth(request)

            def commit() -> dict[str, int]:
                EmployeeAuthentication().authenticate(request)
                authorize_workspace(request, workspace.business_id, Permission.EXECUTE, write=True)
                return save_collections(state.alias, selection, results, employee_id=employee_id)

            response.data = await run_orm_transaction(
                state.alias,
                commit,
                lock_installation=True,
                read_committed=True,
            )

        state.after_commit = collect
        return response


class _DatabaseVerify(RequestSerializer[Any]):
    connectionId = serializers.CharField(trim_whitespace=False)
    attemptId = serializers.CharField(trim_whitespace=False)
    requestId = serializers.CharField(trim_whitespace=False)
    object = serializers.CharField(trim_whitespace=False)
    rule = serializers.CharField(trim_whitespace=False, required=False)


class _DatabaseVerifyV2(_DatabaseVerify):
    connectionRevision = serializers.IntegerField(min_value=1, max_value=2**53 - 1)


class RunDatabaseEvidence(_EvidenceView):
    """Read approved evidence for one authorized run."""

    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Return retained snapshots and available query plans."""
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW_DATABASE_EVIDENCE)
        args = request.query_params
        observed = args.getlist("includeObservedAt")
        if (
            set(args) - {"attemptId", "includeObservedAt"}
            or len(args.getlist("attemptId")) > 1
            or observed not in ([], ["true"], ["false"])
        ):
            raise Problem(400, "INVALID_FILTER", "Invalid evidence attempt filter")
        attempt = args.get("attemptId")
        if attempt is not None:
            try:
                if str(UUID(attempt)) != attempt.lower():
                    raise ValueError
            except ValueError:
                raise Problem(
                    400, "INVALID_FILTER", "Invalid evidence attempt identifier"
                ) from None
        return Response(
            database_evidence(
                native_state(request).alias,
                workspace.business_id,
                run_id.lower(),
                native_employee(request).business_id,
                settings=self.installation,
                attempt_id=attempt.lower() if attempt else None,
                include_observed_at=observed == ["true"],
            )
        )


class VerifyRunDatabaseEvidence(_EvidenceView):
    """Execute a named rule or a bounded observation after authorization."""

    lock_installation_on_write = False
    strict_revision = False

    def post(self, request: Request, workspace_id: str, run_id: str) -> Response:
        """Commit a snapshot only if the session and source policy still allow it."""
        workspace = authorize_workspace(
            request, workspace_id, Permission.QUERY_DATABASE_EVIDENCE, write=True
        )
        change = (
            self.body(request, "DatabaseEvidenceVerifyV2", _DatabaseVerifyV2)
            if self.strict_revision
            else self.body(request, "DatabaseEvidenceVerify", _DatabaseVerify)
        )
        state = native_state(request)
        employee = native_employee(request).business_id
        response = Response()

        def authorize() -> None:
            current, _ = EmployeeAuthentication().authenticate(request)
            if current.business_id != employee:
                raise Problem(401, "AUTHENTICATION_REQUIRED", "Employee session changed")
            authorize_workspace(
                request, workspace.business_id, Permission.QUERY_DATABASE_EVIDENCE, write=True
            )

        async def verify() -> None:
            response.data = await verify_database_evidence(
                Verification(
                    state.alias,
                    self.installation,
                    workspace.business_id,
                    run_id.lower(),
                    EvidenceAccess(
                        employee,
                        authorize,
                        refresh=lambda: self.refresh_oauth(request),
                    ),
                ),
                change,
            )

        state.after_commit = verify
        return response


class DefectRepairContext(_EvidenceView):
    """Resolve evidence for a workspace defect."""

    def get(self, request: Request, workspace_id: str, defect_id: str) -> Response:
        """Return defect evidence and authorized repository excerpts."""
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        state = native_state(request)
        current = repair_context(
            state.alias,
            self.installation,
            workspace.business_id,
            defect_id,
            database_visible=workspace_actor(
                native_employee(request).business_id, workspace
            ).allows(Permission.VIEW_DATABASE_EVIDENCE),
        )
        response = Response(current)
        if not workspace_actor(native_employee(request).business_id, workspace).allows(
            Permission.MANAGE_WORKSPACE
        ):
            return response
        targets = mirror_targets(self.installation, current)
        if not targets:
            return response

        def recheck() -> tuple[dict[str, Any], list[tuple[str, str, str]]]:
            EmployeeAuthentication().authenticate(request)
            current_workspace = authorize_workspace(request, workspace.business_id, Permission.VIEW)
            current = repair_context(
                state.alias,
                self.installation,
                current_workspace.business_id,
                defect_id,
                database_visible=workspace_actor(
                    native_employee(request).business_id, current_workspace
                ).allows(Permission.VIEW_DATABASE_EVIDENCE),
            )
            if not workspace_actor(native_employee(request).business_id, current_workspace).allows(
                Permission.MANAGE_WORKSPACE
            ):
                return current, []
            return current, mirror_targets(self.installation, current)

        async def read_mirrors() -> None:
            excerpts = await mirror_evidence(self.installation, targets)
            await self.refresh_oauth(request)
            confirmed, permitted = await run_orm_transaction(
                state.alias, recheck, read_committed=True
            )
            if permitted == targets:
                confirmed["repositoryEvidence"] = excerpts
            response.data = confirmed

        state.after_commit = read_mirrors
        return response


def evidence_views(
    settings: Settings, verifier: OAuthVerifier | None
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Publish native reads and the explicit split-transaction collection request."""
    sources = EvidenceSources.as_view(configuration=settings)
    connections = EvidenceConnections.as_view(configuration=settings)
    return {
        ("evidence-sources", "GET"): sources,
        ("evidence-sources", "PUT"): sources,
        ("evidence-connections", "GET"): connections,
        ("evidence-connections", "POST"): connections,
        ("evidence-connection", "PUT"): EvidenceConnection.as_view(configuration=settings),
        ("evidence-connection-check", "POST"): EvidenceConnectionCheck.as_view(
            configuration=settings, oauth_verifier=verifier
        ),
        ("run-database-evidence", "GET"): RunDatabaseEvidence.as_view(configuration=settings),
        ("verify-run-database-evidence-v2", "POST"): VerifyRunDatabaseEvidence.as_view(
            configuration=settings, oauth_verifier=verifier, strict_revision=True
        ),
        ("verify-run-database-evidence", "POST"): VerifyRunDatabaseEvidence.as_view(
            configuration=settings, oauth_verifier=verifier
        ),
        ("run-system-logs", "GET"): RunSystemLogs.as_view(configuration=settings),
        ("collect-system-logs", "POST"): CollectRunSystemLogs.as_view(
            configuration=settings, oauth_verifier=verifier
        ),
        ("defect-repair-context", "GET"): DefectRepairContext.as_view(
            configuration=settings, oauth_verifier=verifier
        ),
    }
