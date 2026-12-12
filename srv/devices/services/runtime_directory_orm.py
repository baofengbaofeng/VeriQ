"""The device directory's visible scope is limited by verified members, bindings, and grants; employee REST.

MCP share filtering and online status.
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime, timedelta
from typing import TYPE_CHECKING

from django.db.models import (
    BooleanField,
    Case,
    CharField,
    Exists,
    OuterRef,
    Q,
    QuerySet,
    Value,
    When,
)
from django.db.models.functions import Cast, Collate, Lower
from django.db.models.lookups import Contains

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.role_policy import RolePolicy
from srv.devices.models import RuntimeBindingRow, RuntimeGrantRow
from srv.workspaces.models import ServiceAccountRow
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.devices.models import RuntimeRow
    from srv.workspaces.models import WorkspaceRow

RUNTIME_STATUSES = {"PENDING", "ONLINE", "OFFLINE", "REVOKED"}


RUNTIME_ONLINE_WINDOW = timedelta(seconds=60)


def runtime_presence(runtime: RuntimeRow, observed: datetime) -> str:
    """Return the device's current online status or explicit revoked status at the same observation time.

    Devices lacking a report time are offline.
    """
    if runtime.trust_status == "REVOKED":
        return "REVOKED"
    if runtime.has_last_seen_at and runtime.last_seen_at > observed - RUNTIME_ONLINE_WINDOW:
        return "ONLINE"
    return "OFFLINE"


def workspace_runtime_rows(
    alias: str, employee_id: str, workspace: WorkspaceRow
) -> tuple[QuerySet[RuntimeBindingRow], QuerySet[RuntimeGrantRow], Q]:
    """Limit to devices currently directly owned by the employee, granted to them, or shared within the workspace.

    Mark which bindings they can manage.
    """

    workspace_id = workspace.business_id
    grants = RuntimeGrantRow.objects.using(alias).filter(workspace_id=workspace_id)
    granted = Exists(grants.filter(runtime_id=OuterRef("runtime_id"), user_id=employee_id))
    owned = Q(runtime__has_owner_user_id=True, runtime__owner_user_id=employee_id)
    management = owned
    visibility = owned | Q(shared_with_workspace=True) | Q(has_grant=True)
    if Permission.MANAGE_WORKSPACE in RolePolicy.load(workspace.role_policy).grants(
        workspace.member_role
    ):
        service_owned = Q(runtime__has_owner_service_account_id=True)
        account = ServiceAccountRow.objects.using(alias).filter(
            workspace_id=workspace_id, business_id=OuterRef("runtime__owner_service_account_id")
        )
        management = owned | (service_owned & Q(Exists(account)))
        visibility |= service_owned
    rows = (
        RuntimeBindingRow.objects.using(alias)
        .filter(workspace_id=workspace_id)
        .select_related("runtime")
        .annotate(
            can_manage=Case(
                When(management, then=True), default=False, output_field=BooleanField()
            ),
            has_grant=granted,
        )
    )
    return rows, grants, visibility


def runtime_directory_page(
    rows: QuerySet[RuntimeBindingRow],
    visibility: Q,
    page: Page,
    observed: datetime,
    excluded: Sequence[str],
) -> tuple[list[RuntimeBindingRow], int]:
    """First apply the calling employee's visible scope, then match status and text at the same observation time.

    Paginate directly in the database.
    """
    rows = rows.filter(visibility)
    if excluded:
        status = Case(
            When(runtime__trust_status="REVOKED", then=Value("REVOKED")),
            When(
                runtime__has_last_seen_at=True,
                runtime__last_seen_at__gt=observed - RUNTIME_ONLINE_WINDOW,
                then=Value("ONLINE"),
            ),
            default=Value("OFFLINE"),
        )
        rows = rows.alias(online_status=status).exclude(online_status__in=excluded)
    if page.q:
        collation = "utf8mb4_0900_as_cs"
        term = Lower(Collate(Value(page.q), collation))
        rows = rows.filter(
            Q(Contains(Lower(Collate(Cast("runtime_id", CharField()), collation)), term))
            | Q(Contains(Lower(Collate(Cast("runtime__name", CharField()), collation)), term))
            | Q(Contains(Lower(Collate(Cast("runtime__location", CharField()), collation)), term))
            | Q(
                Contains(
                    Lower(Collate(Cast("runtime__trust_status", CharField()), collation)), term
                )
            )
        )
    total = rows.count()
    offset = (page.page - 1) * page.size
    if offset >= total:
        return [], total
    return (
        list(
            rows.order_by(*page.ordering("-runtime__created_at", "-runtime__id"))[
                offset : offset + page.size
            ]
        ),
        total,
    )
