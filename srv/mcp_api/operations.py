"""Bind executable domain operations to MCP-public input, output, and side-effect contracts.

Employee identity always comes from platform authentication.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Set
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.oauth import OAuthIdentity
from srv.core.problem import Problem

if TYPE_CHECKING:
    from srv.persistence.db import Database

type JsonObject = dict[str, Any]
type Effect = Literal["query", "approval", "async"]

COMMIT_MCP_OPERATION = "commitMcpOperation"


type ReadOperation = Callable[[str, str, JsonObject], JsonObject]


@dataclass(frozen=True, kw_only=True)
class ApprovalPreview:
    """Domain previews produce a human review diff and a server-revalidated version baseline.

    Both are frozen with the input in the same approval record.
    """

    action: str
    summary: str
    diff: list[JsonObject]
    reference_ids: list[str]
    base_revisions: JsonObject


@dataclass(frozen=True, kw_only=True)
class ApprovalAccess:
    """Express shared authorization conditions for Web review and MCP application.

    They combine domain capabilities, optional resource scopes, and active state.
    """

    permission: Permission
    resource_id: str | None = None
    kind: str | None = None
    active_resource: bool = False

    def resource_permission(self, kind: str) -> Permission:
        """Complete operation authorization based on the target resource kind.

        Environment resources require environment management permission; other resources reuse the
        declared domain permission.
        """
        return Permission.MANAGE_ENVIRONMENT if kind == "ENVIRONMENT" else self.permission


@dataclass(frozen=True, kw_only=True)
class OperationContract:
    """Code registers public fields and contract versions.

    Deployment manifests may select tool-public data only within those constraints.
    """

    operation_id: str
    input_schema: JsonObject
    output_schema: JsonObject
    allowed_output_fields: Set[str]
    allowed_item_fields: Set[str] = frozenset()
    mcp_eligible: bool = False
    contract_version: int = 1


@dataclass(frozen=True, kw_only=True)
class OrmReadOperation(OperationContract):
    """Query current business data in the caller's transaction using the verified employee ID.

    Authorization, counting, and paging share the same database snapshot.
    """

    read: ReadOperation
    effect: Literal["query"] = field(default="query", init=False)


type QueueOperation = Callable[
    [str, str, Database, JsonObject], tuple[JsonObject, Callable[[], None] | None]
]


@dataclass(frozen=True, kw_only=True)
class OrmQueueOperation(OperationContract):
    """Register a persistent job under the installation lock and return a safe receipt.

    An optional callback wakes this process's worker after commit.
    """

    enqueue: QueueOperation
    effect: Literal["async"] = field(default="async", init=False)


@dataclass(frozen=True, kw_only=True)
class ExternalOperation(OperationContract):
    """Own explicit authorization transactions around an approved external I/O phase."""

    perform: Callable[
        [Database, OAuthIdentity, str, JsonObject, Callable[[], Awaitable[OAuthIdentity]] | None],
        Awaitable[tuple[JsonObject, str]],
    ]
    effect: Literal["async", "query"] = "async"


@dataclass(frozen=True)
class OrmApprovalCall:
    """Identify the revalidated original employee and authorization.

    The submission stage also carries the approval ID and frozen baseline loaded in the same
    transaction.
    """

    alias: str
    employee_id: str
    grant: OAuthIdentity
    database: Database
    after_commit: Callable[[Callable[[], Awaitable[None]]], None]
    operation_id: str | None = None
    approval_base: JsonObject | None = None


@dataclass(frozen=True, kw_only=True)
class OrmApprovalPolicy:
    """Provide Django approval with synchronous authorization, preview, baseline recheck, and change functions.

    The receipt is validated and written in the same outer transaction.
    """

    authorize: Callable[[OrmApprovalCall, JsonObject], None]
    preview: Callable[[OrmApprovalCall, JsonObject], ApprovalPreview]
    is_current: Callable[[OrmApprovalCall, JsonObject, JsonObject], bool]
    execute: Callable[[OrmApprovalCall, JsonObject], JsonObject]
    receipt_schema: JsonObject
    access: Callable[[JsonObject], ApprovalAccess]


@dataclass(frozen=True, kw_only=True)
class OrmApprovalOperation(OperationContract):
    """Declare Django domain operations requiring original employee confirmation.

    Preparation and application use separate transactional entry points on the same approval policy.
    """

    approval: OrmApprovalPolicy
    effect: Literal["approval"] = field(default="approval", init=False)


@dataclass(frozen=True, kw_only=True)
class ApprovalLifecycleOperation(OperationContract):
    """Declare the protocol contract for querying or submitting approvals.

    The dispatcher calls the shared state machine directly to check the original authorization and
    frozen operation.
    """

    effect: Literal["query", "approval"]


type RegisteredOperation = (
    OrmApprovalOperation
    | OrmReadOperation
    | OrmQueueOperation
    | ApprovalLifecycleOperation
    | ExternalOperation
)


class StaleApproval(Problem):
    """Carry an explicit conflict code when the domain baseline changes.

    The approval service catches this signal and marks the original operation invalid within the
    transaction.
    """

    def __init__(self, code: str, message: str):
        super().__init__(409, code, message)
