"""The workspace device directory first limits members, ownership, and sharing scope, then applies status, search.

Pagination; writes reuse the installation lock and audit transaction.
"""

from collections.abc import Callable
from datetime import datetime
from dataclasses import dataclass
from typing import Any

from django.db.models import (
    QuerySet,
)
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.devices.models import RuntimeBindingRow, RuntimeGrantRow
from srv.devices.services.runtime_directory_orm import (
    RUNTIME_STATUSES,
    runtime_directory_page,
    runtime_presence,
    workspace_runtime_rows,
)
from srv.devices.services.runtime_access_orm import (
    require_current_runtime_owner,
    runtime_active_members,
)
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, enums
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit


def runtime_directory_payload(
    binding: RuntimeBindingRow, grants: list[str], observed: datetime
) -> dict[str, Any]:
    """Build a unified projection for enrollment, the device itself, and the workspace directory.

    Using the same observation time to decide online status and attaching verified sharing information.
    """
    runtime = binding.runtime
    return {
        "id": runtime.business_id,
        "ownerId": (
            runtime.owner_user_id if runtime.has_owner_user_id else runtime.owner_service_account_id
        ),
        "ownerType": "USER" if runtime.has_owner_user_id else "SERVICE_ACCOUNT",
        "workspaceId": binding.workspace_id,
        "name": runtime.name,
        "location": runtime.location,
        "trustStatus": runtime.trust_status,
        "status": runtime_presence(runtime, observed),
        **({"lastSeenAt": stamp(runtime.last_seen_at)} if runtime.has_last_seen_at else {}),
        "capabilities": runtime.capabilities,
        "capabilitiesSource": "DEVICE_REPORTED",
        "sharedWithWorkspace": binding.shared_with_workspace,
        "sharedWithUserIds": grants,
        "allowCredentialDelivery": binding.allow_credential_delivery,
        "canManage": binding.can_manage,
    }


def _bound(
    rows: QuerySet[RuntimeBindingRow], runtime_id: str, *, manager: bool = False
) -> RuntimeBindingRow:
    row = rows.filter(runtime_id=runtime_id).first()
    if row is None:
        raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
    if not row.can_manage and (manager or not (row.shared_with_workspace or row.has_grant)):
        raise Problem(403, "PRIVATE_RUNTIME_FORBIDDEN", "Runtime owner consent required")
    return row


def _users(grants: QuerySet[RuntimeGrantRow]) -> list[str]:
    return list(grants.order_by("user_id").values_list("user_id", flat=True))


class RuntimeDirectory(NativeAPIView):
    """Read the device visible scope, grant list, and delivery configuration from the same database snapshot.

    Returning public directory fields such as the manageable flag.
    """

    def get(self, request: Request, workspace_id: str, runtime_id: str | None = None) -> Response:
        """After verifying workspace view permission, read one device by ownership and sharing scope, or filter, count.

        Paginate over the authorization result.
        """
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        observed = now()
        rows, grants, visibility = workspace_runtime_rows(
            native_state(request).alias, native_employee(request).business_id, workspace
        )
        if runtime_id is not None:
            row = _bound(rows, runtime_id)
            return Response(
                runtime_directory_payload(
                    row, _users(grants.filter(runtime_id=runtime_id)), observed
                )
            )

        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "runtimes")
        selected, total = runtime_directory_page(
            rows, visibility, page, observed, enums(args, "excludeStatus", RUNTIME_STATUSES)
        )
        if not selected:
            return Response(page.result([], total))
        shared = _shared_users(grants, selected)
        return Response(
            page.result(
                [
                    runtime_directory_payload(row, shared[row.runtime_id], observed)
                    for row in selected
                ],
                total,
            )
        )


def _shared_users(
    grants: QuerySet[RuntimeGrantRow], selected: list[RuntimeBindingRow]
) -> dict[str, list[str]]:
    identifiers = [row.runtime_id for row in selected]
    shared: dict[str, list[str]] = {identifier: [] for identifier in identifiers}
    for identifier, user in (
        grants.filter(runtime_id__in=identifiers)
        .order_by("user_id")
        .values_list("runtime_id", "user_id")
    ):
        shared[identifier].append(user)
    return shared


def runtime_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the workspace device directory, sharing, trust, credential delivery.

    Revocation as production Django method callbacks, reusing employee authentication.
    """
    view = RuntimeDirectory.as_view()
    return {
        ("runtimes", "GET"): view,
        ("runtime", "GET"): view,
        ("runtime-grants", "PUT"): RuntimeGrants.as_view(),
        ("runtime-trust", "PUT"): RuntimeTrust.as_view(),
        ("runtime-delivery", "PUT"): RuntimeDelivery.as_view(),
        ("runtime-revoke", "POST"): RuntimeRevoke.as_view(),
    }


@dataclass(frozen=True, kw_only=True)
class _RuntimeChange:
    """Apply trust, sharing and credential-delivery changes in the same authorized transaction."""

    delivery: bool
    trust: str | None = None
    capability: str = "DEVICE_ACCESS"
    shared: bool | None = None
    revoke: bool = False
    grants_changed: bool = False


def _update_runtime(
    request: Request,
    workspace: WorkspaceRow,
    binding: RuntimeBindingRow,
    action: str,
    change: _RuntimeChange,
) -> None:
    state = native_state(request)
    runtime = binding.runtime
    binding_fields = ["updated_by", "allow_credential_delivery"]
    changed = change.grants_changed or binding.allow_credential_delivery != change.delivery
    binding.updated_by = state.actor
    binding.allow_credential_delivery = change.delivery
    if change.shared is not None:
        changed |= binding.shared_with_workspace != change.shared
        binding.shared_with_workspace = change.shared
        binding_fields.append("shared_with_workspace")
    if change.revoke:
        changed |= binding.active
        binding.active = False
        binding_fields.append("active")
    if change.trust is not None and runtime.trust_status != change.trust:
        changed = True
        runtime.trust_status = change.trust
        runtime.updated_by = state.actor
        runtime.save(using=state.alias, update_fields=["trust_status", "updated_by"])
    if change.revoke and not changed:
        return
    binding.save(using=state.alias, update_fields=binding_fields)
    record_workspace_audit(request, workspace, action, runtime.business_id)
    if changed:
        record_workspace_form_receipt(
            request,
            workspace.business_id,
            action,
            runtime.business_id,
            capability=change.capability,
        )


def _mutation_target(
    request: Request,
    workspace_id: str,
    runtime_id: str,
    *,
    manager: bool = False,
) -> tuple[WorkspaceRow, RuntimeBindingRow, QuerySet[RuntimeGrantRow]]:
    workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
    rows, grants, _ = workspace_runtime_rows(
        native_state(request).alias, native_employee(request).business_id, workspace
    )
    return (
        workspace,
        _bound(rows, runtime_id, manager=manager),
        grants.filter(runtime_id=runtime_id),
    )


class _Grants(RequestSerializer[dict[str, Any]]):
    workspaceId = serializers.CharField(trim_whitespace=False)
    userIds = serializers.ListField(child=serializers.CharField(trim_whitespace=False))
    sharedWithWorkspace = serializers.BooleanField()


class _Delivery(RequestSerializer[dict[str, Any]]):
    allowCredentialDelivery = serializers.BooleanField()


class _Trust(_Delivery):
    trustStatus = serializers.CharField(trim_whitespace=False)


class _Empty(RequestSerializer[dict[str, Any]]):
    pass


class RuntimeGrants(NativeAPIView):
    """A device manager can update workspace sharing and explicit audiences.

    The transaction that rewrites the sharing scope also resets managed approval and credential delivery.
    """

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """Verify device management and execution permission, resolve valid workspace audiences, and save grants.

        Audit results within the installation transaction.
        """
        data = self.body(request, "RuntimeGrantWrite", _Grants)
        workspace, binding, grants = _mutation_target(
            request, workspace_id, runtime_id, manager=True
        )
        if data["workspaceId"] != workspace.business_id:
            raise Problem(422, "INVALID_REFERENCE", "Grant belongs to another Workspace")
        if binding.runtime.trust_status == "REVOKED":
            raise Problem(409, "DEVICE_REVOKED", "Revoked Runtime cannot be shared")
        authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        state = native_state(request)
        users = sorted(data["userIds"])
        previous = _users(grants)
        actor_id = native_employee(request).business_id
        if actor_id in previous and actor_id not in users:
            raise Problem(
                409, "SELF_REMOVAL_FORBIDDEN", "You cannot remove your own device sharing grant"
            )
        if runtime_active_members(state.alias, workspace_id).filter(
            user_id__in=users
        ).count() != len(users):
            raise Problem(
                422, "INVALID_REFERENCE", "Share target must be a current Workspace member"
            )
        grants.exclude(user_id__in=users).delete()
        RuntimeGrantRow.objects.using(state.alias).bulk_create(
            [
                RuntimeGrantRow(
                    runtime_id=runtime_id,
                    workspace_id=workspace_id,
                    user_id=user,
                    created_by=state.actor,
                    updated_by=state.actor,
                )
                for user in users
                if user not in previous
            ]
        )
        _update_runtime(
            request,
            workspace,
            binding,
            "runtime.grants_changed",
            _RuntimeChange(
                trust="USER_REGISTERED",
                shared=data["sharedWithWorkspace"],
                delivery=False,
                grants_changed=previous != users,
            ),
        )
        return Response(runtime_directory_payload(binding, users, now()))


class RuntimeTrust(NativeAPIView):
    """A system administrator re-checks the owner before updating device trust.

    Managed approval requires workspace sharing enabled or a registered sharing audience.
    """

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """Validate the device binding and administrator role; setting managed trust requires owner consent.

        Enabling credential delivery also requires environment management permission.
        """
        data = self.body(request, "RuntimeTrustWrite", _Trust)
        workspace, binding, grants = _mutation_target(request, workspace_id, runtime_id)
        if not native_employee(request).system_admin:
            raise Problem(
                403, "ADMIN_REQUIRED", "Only a system administrator can approve Runtime trust"
            )
        require_current_runtime_owner(native_state(request).alias, workspace, binding)
        users = _users(grants)
        trust = data["trustStatus"]
        delivery = data["allowCredentialDelivery"]
        if trust == "MANAGED" and not (binding.shared_with_workspace or users):
            raise Problem(
                403, "OWNER_CONSENT_REQUIRED", "Owner must share the Runtime before trust approval"
            )
        if delivery and trust != "MANAGED":
            raise Problem(400, "INVALID_REQUEST", "Credential delivery requires MANAGED trust")
        if delivery:
            authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        _update_runtime(
            request,
            workspace,
            binding,
            "runtime.trust_changed",
            _RuntimeChange(trust=trust, delivery=delivery),
        )
        return Response(runtime_directory_payload(binding, users, now()))


class RuntimeDelivery(NativeAPIView):
    """Update the device's explicit credential delivery permission.

    Enabling it requires the current owner to remain valid and the shared device to keep approved managed trust.
    """

    def put(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """Check environment management permission in the current workspace, re-check sharing.

        Trust conditions under the new delivery setting, and return the updated device information.
        """
        data = self.body(request, "RuntimeCredentialDeliveryWrite", _Delivery)
        workspace, binding, grants = _mutation_target(request, workspace_id, runtime_id)
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True)
        delivery = data["allowCredentialDelivery"]
        users = _users(grants)
        if delivery:
            require_current_runtime_owner(native_state(request).alias, workspace, binding)
            if (
                not (binding.shared_with_workspace or users)
                or binding.runtime.trust_status != "MANAGED"
            ):
                raise Problem(
                    403,
                    "CREDENTIAL_DELIVERY_FORBIDDEN",
                    "Credential delivery requires owner consent and MANAGED trust",
                )
        _update_runtime(
            request,
            workspace,
            binding,
            "runtime.credential_delivery_changed",
            _RuntimeChange(capability="DEVICE_CREDENTIAL_DELIVERY", delivery=delivery),
        )
        return Response(runtime_directory_payload(binding, users, now()))


class RuntimeRevoke(NativeAPIView):
    """A device manager can revoke repeatedly, invalidating the current binding.

    Device credential authorization within the installation transaction and disabling device credential delivery.
    """

    def post(self, request: Request, workspace_id: str, runtime_id: str) -> Response:
        """Accept an empty request object and confirm current device management permission, write the revocation.

        First audit within the installation transaction, and return the device directory representation.
        """
        self.body(request, "EmptyObject", _Empty)
        workspace, binding, grants = _mutation_target(
            request, workspace_id, runtime_id, manager=True
        )
        _update_runtime(
            request,
            workspace,
            binding,
            "runtime.revoked",
            _RuntimeChange(trust="REVOKED", delivery=False, revoke=True),
        )
        return Response(runtime_directory_payload(binding, _users(grants), now()))
