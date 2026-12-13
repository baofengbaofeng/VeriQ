"""Expose approved evidence sources and correlated system logs to MCP employees."""

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.mcp_api.approvals import approval_operation
from srv.mcp_api.operations import (
    ApprovalAccess,
    ApprovalPreview,
    ExternalOperation,
    JsonObject,
    OrmApprovalCall,
    OrmApprovalPolicy,
    OrmReadOperation,
    RegisteredOperation,
)
from srv.mcp_api.queries import (
    IDENTIFIER,
    expanded_schema,
    PAGE_FIELDS,
    WORKSPACE,
    object_schema,
    orm_query_operation,
    page_args,
)
from srv.accounts.oauth_orm import resolve_native_oauth
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.quality.database_evidence import (
    EvidenceAccess,
    Verification,
    database_evidence,
    verify_database_evidence,
)
from srv.quality.evidence_connections import connection_page
from srv.quality.evidence_sources import (
    evidence_source,
    source_configuration,
    update_sources,
    validated_sources,
)
from srv.quality.repair_context import mirror_evidence, mirror_targets, repair_context
from srv.quality.system_logs import (
    LogCollections,
    fetch_collections,
    log_page,
    plan_collections,
    save_collections,
)
from srv.workspaces.services.access_orm import authorize_workspace_member, workspace_actor

if TYPE_CHECKING:
    from srv.accounts.auth.oauth import OAuthIdentity
    from srv.config.settings import Settings
    from srv.persistence.db import Database
    from srv.workspaces.models import WorkspaceRow


def _connection_inventory() -> OrmReadOperation:
    inventory = expanded_schema("EvidenceConnectionPageDTO")
    del inventory["properties"]["totalPages"]
    inventory["required"].remove("totalPages")
    variants = inventory["properties"]["items"]["items"]["oneOf"]
    item_fields = {
        **variants[0]["properties"],
        "kind": {"enum": [variant["properties"]["kind"]["const"] for variant in variants]},
        "settings": {"anyOf": [variant["properties"]["settings"] for variant in variants]},
    }
    inventory["properties"]["items"]["items"] = object_schema(
        item_fields, tuple(variants[0]["required"])
    )

    def inventory_read(alias: str, employee: str, args: JsonObject) -> JsonObject:
        workspace = authorize_workspace_member(
            alias, employee, args["workspaceId"], Permission.MANAGE_WORKSPACE
        )
        return connection_page(
            alias,
            workspace.business_id,
            page_args(args),
            kind=args.get("kind"),
            logs=args.get("group") == "LOG",
        )

    return OrmReadOperation(
        operation_id="listEvidenceConnections",
        input_schema=object_schema(
            {
                **WORKSPACE,
                **PAGE_FIELDS,
                "kind": {"enum": ["LOCAL", "ELK", "SSH", "GIT", "DATABASE"]},
                "group": {"const": "LOG"},
            },
            ("workspaceId",),
        ),
        output_schema=inventory,
        allowed_output_fields=frozenset(inventory["properties"]),
        allowed_item_fields=frozenset(item_fields),
        read=inventory_read,
        mcp_eligible=True,
    )


def _source_operations(settings: "Settings") -> list[RegisteredOperation]:
    policy = Permission.MANAGE_WORKSPACE
    sources = expanded_schema("EvidenceSourcesDTO")
    workspace_input = object_schema(WORKSPACE, ("workspaceId",))
    source_change = {**WORKSPACE, "change": expanded_schema("EvidenceSourcesWrite")}

    def read_sources(alias: str, employee: str, args: JsonObject) -> JsonObject:
        workspace = authorize_workspace_member(alias, employee, args["workspaceId"], policy)
        return source_configuration(settings, evidence_source(alias, workspace.business_id))

    def authorize(call: OrmApprovalCall, args: JsonObject) -> None:
        authorize_workspace_member(
            call.alias, call.employee_id, args["workspaceId"], policy, write=True
        )

    def revision(call: OrmApprovalCall, args: JsonObject) -> int:
        row = evidence_source(call.alias, args["workspaceId"])
        return int(row.revision) if row else 0

    def preview(call: OrmApprovalCall, args: JsonObject) -> ApprovalPreview:
        current = revision(call, args)
        change = args["change"]
        if change["revision"] != current:
            raise Problem(
                409, "EVIDENCE_SOURCE_CONFLICT", "Read the latest workspace evidence settings"
            )
        validated_sources(settings, change)
        return ApprovalPreview(
            action="UPDATE_EVIDENCE_SOURCES",
            summary="Update workspace evidence source settings.",
            diff=[{"path": "evidenceSources", "changeType": "SET", "after": change}],
            reference_ids=[args["workspaceId"]],
            base_revisions={"revision": current},
        )

    def update(call: OrmApprovalCall, args: JsonObject) -> JsonObject:
        return update_sources(
            call.alias, settings, args["workspaceId"], call.employee_id, args["change"]
        )

    return [
        OrmReadOperation(
            operation_id="getEvidenceSources",
            input_schema=workspace_input,
            output_schema=sources,
            allowed_output_fields=frozenset(sources["properties"]),
            read=read_sources,
            mcp_eligible=True,
        ),
        approval_operation(
            operation_id="updateEvidenceSources",
            input_schema=object_schema(source_change, tuple(source_change)),
            approval=OrmApprovalPolicy(
                authorize=authorize,
                preview=preview,
                is_current=lambda call, args, base: revision(call, args) == base.get("revision"),
                execute=update,
                receipt_schema=sources,
                access=lambda _: ApprovalAccess(permission=policy),
            ),
        ),
    ]


def evidence_operations(settings: "Settings") -> list[RegisteredOperation]:
    """Bind shared source, log and defect services under their current permissions."""

    run = {"runId": IDENTIFIER}

    def logs(alias: str, employee: str, workspace: "WorkspaceRow", args: JsonObject) -> JsonObject:
        # Workspace authorization already resolved the employee before invoking this projection.
        del employee
        return log_page(alias, settings, workspace.business_id, args["runId"], page_args(args))

    async def repair(
        db: "Database",
        grant: "OAuthIdentity",
        session_id: str,
        args: JsonObject,
        refresh: Callable[[], Awaitable["OAuthIdentity"]] | None,
    ) -> tuple[JsonObject, str]:

        alias = orm_alias(db.settings)

        def read() -> tuple[JsonObject, list[tuple[str, str, str]]]:
            employee, _ = resolve_native_oauth(alias, grant, session_id)
            workspace = authorize_workspace_member(alias, employee.business_id, args["workspaceId"])
            context = repair_context(
                alias,
                settings,
                workspace.business_id,
                args["defectId"],
                database_visible=workspace_actor(employee.business_id, workspace).allows(
                    Permission.VIEW_DATABASE_EVIDENCE
                ),
            )
            if not workspace_actor(employee.business_id, workspace).allows(
                Permission.MANAGE_WORKSPACE
            ):
                return context, []
            return context, mirror_targets(settings, context)

        context, targets = await run_orm_transaction(alias, read)
        if targets:
            evidence = await mirror_evidence(settings, targets)
            if refresh:
                grant = await refresh()
            context, current = await run_orm_transaction(alias, read)
            if current == targets:
                context["repositoryEvidence"] = evidence
        return context, session_id

    async def collect(
        db: "Database",
        grant: "OAuthIdentity",
        session_id: str,
        args: JsonObject,
        refresh: Callable[[], Awaitable["OAuthIdentity"]] | None,
    ) -> tuple[JsonObject, str]:

        alias = orm_alias(db.settings)

        def authorized() -> str:
            employee, _ = resolve_native_oauth(alias, grant, session_id)
            authorize_workspace_member(
                alias, employee.business_id, args["workspaceId"], Permission.EXECUTE, write=True
            )
            return employee.business_id

        def prepare() -> LogCollections:
            authorized()
            return plan_collections(alias, settings, args["workspaceId"], args["runId"])

        selection = await run_orm_transaction(alias, prepare)
        events = await fetch_collections(settings, selection)
        if refresh:
            grant = await refresh()
        result = await run_orm_transaction(
            alias,
            lambda: save_collections(alias, selection, events, employee_id=authorized()),
            lock_installation=True,
            read_committed=True,
        )
        return result, session_id

    def database_page(alias: str, employee: str, args: JsonObject) -> JsonObject:
        return database_evidence(
            alias,
            args["workspaceId"],
            args["runId"],
            employee,
            settings=settings,
            attempt_id=args.get("attemptId"),
            include_observed_at=args.get("includeObservedAt", False),
        )

    async def verify(
        db: "Database",
        grant: "OAuthIdentity",
        session_id: str,
        args: JsonObject,
        refresh: Callable[[], Awaitable["OAuthIdentity"]] | None,
    ) -> tuple[JsonObject, str]:

        alias = orm_alias(db.settings)

        def authorize() -> str:
            employee, _ = resolve_native_oauth(alias, grant, session_id)
            return employee.business_id

        async def refresh_original() -> None:
            nonlocal grant
            if refresh:
                grant = await refresh()

        employee = await run_orm_transaction(alias, authorize)
        snapshot = await verify_database_evidence(
            Verification(
                alias,
                settings,
                args["workspaceId"],
                args["runId"],
                EvidenceAccess(
                    employee,
                    authorize,
                    refresh=refresh_original,
                ),
            ),
            args["change"],
        )
        return snapshot, session_id

    database_page_schema = expanded_schema("DatabaseEvidencePage")
    snapshot_schema = expanded_schema("DatabaseEvidenceSnapshot")
    collection = expanded_schema("SystemLogCollectionDTO")
    repair_dto = expanded_schema("DefectRepairContextDTO")
    log_fields = expanded_schema("SystemLogPageDTO")["properties"]["items"]["items"]["properties"]
    return [
        _connection_inventory(),
        OrmReadOperation(
            operation_id="getRunDatabaseEvidence",
            input_schema=object_schema(
                {
                    **WORKSPACE,
                    **run,
                    "attemptId": IDENTIFIER,
                    "includeObservedAt": {"type": "boolean"},
                },
                ("workspaceId", "runId"),
            ),
            output_schema=database_page_schema,
            allowed_output_fields=frozenset(database_page_schema["properties"]),
            allowed_item_fields=frozenset(snapshot_schema["properties"]),
            read=database_page,
            mcp_eligible=True,
        ),
        ExternalOperation(
            operation_id="verifyRunDatabaseEvidence",
            input_schema=object_schema(
                {**WORKSPACE, **run, "change": expanded_schema("DatabaseEvidenceVerify")},
                ("workspaceId", "runId", "change"),
            ),
            output_schema=snapshot_schema,
            allowed_output_fields=frozenset(snapshot_schema["properties"]),
            perform=verify,
            mcp_eligible=True,
        ),
        ExternalOperation(
            operation_id="verifyRunDatabaseEvidenceV2",
            input_schema=object_schema(
                {**WORKSPACE, **run, "change": expanded_schema("DatabaseEvidenceVerifyV2")},
                ("workspaceId", "runId", "change"),
            ),
            output_schema=snapshot_schema,
            allowed_output_fields=frozenset(snapshot_schema["properties"]),
            perform=verify,
            mcp_eligible=True,
        ),
        *_source_operations(settings),
        orm_query_operation(
            "listRunSystemLogs",
            logs,
            paginated=True,
            inputs={**run, **PAGE_FIELDS},
            required=("runId",),
            outputs=log_fields,
        ),
        ExternalOperation(
            operation_id="collectRunSystemLogs",
            input_schema=object_schema({**WORKSPACE, **run}, ("workspaceId", "runId")),
            output_schema=collection,
            allowed_output_fields=frozenset(collection["properties"]),
            perform=collect,
            mcp_eligible=True,
        ),
        ExternalOperation(
            operation_id="getDefectRepairContext",
            input_schema=object_schema(
                {**WORKSPACE, "defectId": IDENTIFIER}, ("workspaceId", "defectId")
            ),
            output_schema=repair_dto,
            allowed_output_fields=frozenset(repair_dto["properties"]),
            perform=repair,
            effect="query",
            mcp_eligible=True,
        ),
    ]
