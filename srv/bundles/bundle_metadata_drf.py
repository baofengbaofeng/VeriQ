"""Bundle history directory, details, and issuer public keys use native Django queries and device identity."""

from collections.abc import Callable

from django.db.models import CharField, Q, Value
from django.db.models.functions import Cast, Collate, Lower
from django.db.models.lookups import Contains
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.role_policy import RolePolicy
from srv.bundles.issuer import Issuer
from srv.bundles.models import BundleRow
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.devices.native_access import require_native_device
from srv.reports.models import ArtifactRow
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    NativeMachineAPIView,
    native_state,
)
from srv.transport.pagination import Page
from srv.workspaces.native_access import authorize_workspace


def _representation(row: BundleRow) -> dict[str, str]:
    return {
        "id": row.business_id,
        "workspaceId": row.workspace_id,
        "manifestSha256": row.manifest_hash,
        "snapshotSha256": row.snapshot_hash,
        "validationStatus": row.validation_status,
        "createdAt": stamp(row.created_at),
    }


class BundleMetadata(NativeAPIView):
    """Return historical snapshot metadata only within the current authorization scope.

    Details also check the retention period.
    """

    lock_installation_on_read = True

    def get(self, request: Request, workspace_id: str, bundle_id: str | None = None) -> Response:
        """Authorize workspace downloads and return the metadata for the requested bundle."""
        workspace = authorize_workspace(request, workspace_id, Permission.DOWNLOAD)
        alias = native_state(request).alias
        rows = BundleRow.objects.using(alias).filter(workspace_id=workspace_id)
        if bundle_id is not None:
            row = rows.filter(business_id=bundle_id).first()
            if row is None:
                raise Problem(404, "BUNDLE_NOT_FOUND", "Bundle not found")
            if row.contains_draft:
                authorize_workspace(request, workspace_id, Permission.EDIT)
            expired = (
                ArtifactRow.objects.using(alias)
                .filter(
                    workspace_id=workspace_id,
                    sha256=row.archive_hash,
                    has_expired_at=True,
                )
                .exists()
            )
            if expired:
                raise Problem(410, "BUNDLE_EXPIRED", "Bundle archive retention has expired")
            return Response(_representation(row))
        page = Page.read(DjangoQueryArguments(request.query_params))
        if Permission.EDIT not in RolePolicy.load(workspace.role_policy).grants(
            workspace.member_role
        ):
            rows = rows.filter(contains_draft=False)
        if page.q:
            collation = "utf8mb4_0900_as_cs"
            term = Lower(Collate(Value(page.q), collation))
            rows = rows.filter(
                Q(Contains(Lower(Collate(Cast("business_id", CharField()), collation)), term))
                | Q(
                    Contains(
                        Lower(Collate(Cast("validation_status", CharField()), collation)), term
                    )
                )
                | Q(Contains(Lower(Collate(Cast("manifest_hash", CharField()), collation)), term))
            )
        total = rows.count()
        offset = (page.page - 1) * page.size
        selected = (
            rows.order_by("business_id")[offset : offset + page.size] if offset < total else []
        )
        return Response(page.result([_representation(row) for row in selected], total))


class RuntimeIssuer(NativeMachineAPIView):
    """Only the current device can read the operator's issuer public key."""

    lock_installation_on_read = True
    issuer_path: str | None = None

    def get(self, request: Request) -> Response:
        """Authenticate the device before returning the public bundle issuer metadata."""
        require_native_device(request, request.headers.get("Authorization", ""))
        return Response(Issuer(self.issuer_path).public())


def bundle_metadata_views(
    issuer_path: str | None,
) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register employee and device bundle metadata read operations."""
    view = BundleMetadata.as_view()
    return {
        ("bundle-history", "GET"): view,
        ("bundle", "GET"): view,
        ("issuer-trust", "GET"): RuntimeIssuer.as_view(issuer_path=issuer_path),
    }
