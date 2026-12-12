"""Workspace credential governance and Runtime exact-version resolution use current permissions.

The installation write lock.
"""

import json
from collections.abc import Callable, Iterable
from hashlib import sha256
from typing import Any
from uuid import uuid4

from django.db.models import (
    BooleanField,
    Case,
    CharField,
    F,
    Func,
    Min,
    Model,
    Q,
    QuerySet,
    Subquery,
    Value,
    When,
)
from django.db.models.functions import Cast, Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.agent.native_receipts import record_workspace_form_receipt
from srv.config.settings import Settings
from srv.core.clock import now, stamp
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.credentials.crypto import EncryptedValue
from srv.credentials.models import AuthAdapterRow, CredentialVersionRow, SecretReferenceRow
from srv.credentials.service import configured_keyring
from srv.execution.native_attempt_access import native_attempt_header_proof, require_native_attempt
from srv.execution.services.attempt_access_orm import AttemptAuthority
from srv.reports.artifact_orm import read_native_artifact
from srv.resources.resource_references_orm import freeze_native_identities
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    NativeMachineAPIView,
    native_state,
)
from srv.transport.pagination import (
    Page,
    argument,
    boolean_filter,
    enums,
    identifier_filter,
    text_filter,
)
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit

_METADATA_COLUMNS = ("business_id", "secret_ref", "allowed_identity_ids", "revoked", "created_at")
_ADAPTER_KINDS = {"HTTP_BEARER", "HTTP_SESSION", "BROWSER_SSO"}


class _RotateCredential(RequestSerializer[Any]):
    value = serializers.DictField()
    allowedIdentityIds = serializers.ListField(child=serializers.CharField(trim_whitespace=False))


class _CreateCredential(_RotateCredential):
    secretRef = serializers.CharField(trim_whitespace=False)


class _CreateAdapter(RequestSerializer[Any]):
    configuration = serializers.DictField()


class _ResolveCredentialRequest(RequestSerializer[Any]):
    secretRef = serializers.CharField(allow_blank=True, trim_whitespace=False)
    versionId = serializers.CharField(trim_whitespace=False)


class _Empty(RequestSerializer[Any]):
    """Empty objects are validated by the shared HTTP contract."""


def _credential(row: CredentialVersionRow) -> dict[str, Any]:
    return {
        "secretRef": row.secret_ref,
        "versionId": row.business_id,
        "allowedIdentityIds": row.allowed_identity_ids,
        "revoked": row.revoked,
        "createdAt": stamp(row.created_at),
    }


def _adapter(row: AuthAdapterRow) -> dict[str, Any]:
    return {
        "workspaceId": row.workspace_id,
        "versionId": row.business_id,
        "configuration": row.configuration,
        "contentHash": row.content_hash,
        "revoked": row.revoked,
    }


def _change(
    request: Request, workspace: WorkspaceRow, action: str, version: str, *, form: bool = True
) -> None:
    if form:
        record_workspace_form_receipt(
            request, workspace.business_id, action, version, capability="AUTH_CREDENTIALS"
        )
    record_workspace_audit(request, workspace, action, version)


def _window[T: Model](
    query: QuerySet[T], page: Page, ordering: tuple[str, ...], *search: str
) -> tuple[Iterable[T], int]:
    if page.q:
        aliases = {}
        matches = Q()
        term = page.q.lower()
        for index, field in enumerate(search):
            name = f"search_value_{index}"
            aliases[name] = Lower(Cast(field, CharField()))
            matches |= Q(**{f"{name}__contains": term})
        query = query.alias(**aliases).filter(matches)
    total = query.count()
    start = (page.page - 1) * page.size
    return (query.order_by(*ordering)[start : start + page.size] if start < total else (), total)


def _status_label() -> Case:
    return Case(When(revoked=True, then=Value("REVOKED")), default=Value("ACTIVE"))


class _IssuingCredential(NativeAPIView):
    config: Settings | None = None

    def issue(
        self,
        request: Request,
        workspace_id: str,
        secret_ref: str,
        data: dict[str, Any],
        *,
        new: bool,
    ) -> Response:
        """Apply workspace authorization and issue the requested credential version."""
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True
        )
        state = native_state(request)
        references = SecretReferenceRow.objects.using(state.alias)
        exists = references.filter(workspace_id=workspace_id, key=secret_ref).exists()
        if new and exists:
            raise Problem(409, "CREDENTIAL_EXISTS", "Credential reference already exists")
        if not new and not exists:
            raise Problem(404, "CREDENTIAL_NOT_FOUND", "Credential reference not found")
        if not exists:
            references.create(
                workspace_id=workspace_id,
                key=secret_ref,
                created_at=now(),
                created_by=state.actor,
                updated_by=state.actor,
            )
        assert self.config is not None
        version = str(uuid4())
        sealed = configured_keyring(self.config).encrypt(
            workspace_id, secret_ref, version, data["value"]
        )
        row = CredentialVersionRow.objects.using(state.alias).create(
            business_id=version,
            workspace_id=workspace_id,
            secret_ref=secret_ref,
            key_id=sealed.key_id,
            nonce=sealed.nonce,
            ciphertext=sealed.ciphertext,
            allowed_identity_ids=data["allowedIdentityIds"],
            revoked=False,
            created_at=now(),
            created_by=state.actor,
            updated_by=state.actor,
        )
        _change(request, workspace, "credential.version.created", version)
        return Response(_credential(row), status=201)


class _Credentials(_IssuingCredential):
    def get(self, request: Request, workspace_id: str) -> Response:
        """List credential versions under the workspace environment management policy."""
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "credentials")
        scoped = CredentialVersionRow.objects.using(native_state(request).alias).filter(
            workspace_id=workspace_id
        )
        versions = scoped.only(*_METADATA_COLUMNS)
        if (revoked := boolean_filter(args, "revoked")) is not None:
            versions = versions.filter(revoked=revoked)
        if (version := identifier_filter(args, "versionId")) is not None:
            versions = versions.filter(business_id=version)
        if (reference := text_filter(args, "secretRef", secret=True)) is not None:
            versions = versions.filter(secret_ref=reference)
        if (identity := argument(args, "identityId")) is not None:
            if not identity:
                raise Problem(400, "INVALID_FILTER", "Invalid identity ID")
            versions = versions.filter(
                Func(
                    F("allowed_identity_ids"),
                    Func(Value(identity), function="JSON_QUOTE"),
                    function="JSON_CONTAINS",
                    output_field=BooleanField(),
                )
            )
        if boolean_filter(args, "distinctRef") is True:
            representative = (
                versions.values("secret_ref")
                .annotate(earliest=Min("business_id"))
                .values("earliest")
            )
            versions = scoped.filter(business_id__in=Subquery(representative)).only(
                *_METADATA_COLUMNS
            )
            rows, total = _window(versions, page, ("secret_ref", "business_id"), "secret_ref")
        else:
            versions = versions.alias(search_status=_status_label())
            rows, total = _window(
                versions,
                page,
                page.ordering(),
                "secret_ref",
                "business_id",
                "allowed_identity_ids",
                "search_status",
            )
        return Response(page.result([_credential(row) for row in rows], total))

    def post(self, request: Request, workspace_id: str) -> Response:
        """Validate a new credential request before issuing the initial version."""
        data = self.body(request, "CredentialCreate", _CreateCredential)
        return self.issue(request, workspace_id, data["secretRef"], data, new=True)


class _Rotate(_IssuingCredential):
    def post(self, request: Request, workspace_id: str, secret_ref: str) -> Response:
        """Validate the rotation request before issuing the replacement credential version."""
        data = self.body(request, "CredentialRotate", _RotateCredential)
        return self.issue(request, workspace_id, secret_ref, data, new=False)


class _RevokeCredential(NativeAPIView):
    def post(
        self, request: Request, workspace_id: str, secret_ref: str, version_id: str
    ) -> Response:
        """Validate the empty request and revoke the selected credential version."""
        self.body(request, "EmptyObject", _Empty)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True
        )
        state = native_state(request)
        row = (
            CredentialVersionRow.objects.using(state.alias)
            .select_for_update()
            .only(*_METADATA_COLUMNS)
            .filter(workspace_id=workspace_id, secret_ref=secret_ref, business_id=version_id)
            .first()
        )
        if row is None:
            raise Problem(404, "CREDENTIAL_NOT_FOUND", "Credential version not found")
        _change(request, workspace, "credential.version.revoked", version_id, form=not row.revoked)
        if not row.revoked:
            row.revoked, row.updated_by = True, state.actor
            row.save(update_fields=["revoked", "updated_by"])
        return Response(_credential(row))


def _config_field(path: str) -> Func:
    field = Func(F("configuration"), Value(path), function="JSON_EXTRACT")
    return Func(field, function="JSON_UNQUOTE", output_field=CharField())


class _AuthAdapters(NativeAPIView):
    def get(self, request: Request, workspace_id: str) -> Response:
        """List authentication adapter versions authorized for the workspace."""
        authorize_workspace(request, workspace_id, Permission.MANAGE_ENVIRONMENT)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "adapters")
        adapters = AuthAdapterRow.objects.using(native_state(request).alias).filter(
            workspace_id=workspace_id
        )
        if (revoked := boolean_filter(args, "revoked")) is not None:
            adapters = adapters.filter(revoked=revoked)
        if (version := identifier_filter(args, "versionId")) is not None:
            adapters = adapters.filter(business_id=version)
        kinds = enums(args, "kind", _ADAPTER_KINDS)
        adapters = adapters.alias(adapter_kind=_config_field("$.kind"))
        if kinds:
            adapters = adapters.filter(adapter_kind__in=kinds)
        if page.q:
            adapters = adapters.alias(
                identity_path=_config_field("$.identityPath"),
                identity_pointer=_config_field("$.identityPointer"),
                search_status=_status_label(),
            )
        rows, total = _window(
            adapters,
            page,
            page.ordering(),
            "business_id",
            "adapter_kind",
            "identity_path",
            "identity_pointer",
            "search_status",
        )
        return Response(page.result([_adapter(row) for row in rows], total))

    def post(self, request: Request, workspace_id: str) -> Response:
        """Validate and create an authentication adapter version for the workspace."""
        data = self.body(request, "AuthAdapterCreate", _CreateAdapter)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True
        )
        state = native_state(request)
        configuration = data["configuration"]
        row = AuthAdapterRow.objects.using(state.alias).create(
            business_id=str(uuid4()),
            workspace_id=workspace_id,
            configuration=configuration,
            content_hash=sha256(canonical_bytes(configuration)).hexdigest(),
            revoked=False,
            created_at=now(),
            created_by=state.actor,
            updated_by=state.actor,
        )
        _change(request, workspace, "auth_adapter.created", row.business_id)
        return Response(_adapter(row), status=201)


class _RevokeAdapter(NativeAPIView):
    def post(self, request: Request, workspace_id: str, version_id: str) -> Response:
        """Validate the empty request and revoke the selected authentication adapter version."""
        self.body(request, "EmptyObject", _Empty)
        workspace = authorize_workspace(
            request, workspace_id, Permission.MANAGE_ENVIRONMENT, write=True
        )
        state = native_state(request)
        row = (
            AuthAdapterRow.objects.using(state.alias)
            .select_for_update()
            .filter(workspace_id=workspace_id, business_id=version_id)
            .first()
        )
        if row is None:
            raise Problem(404, "AUTH_ADAPTER_NOT_FOUND", "Authentication adapter not found")
        _change(request, workspace, "auth_adapter.revoked", version_id, form=not row.revoked)
        if not row.revoked:
            row.revoked, row.updated_by = True, state.actor
            row.save(update_fields=["revoked", "updated_by"])
        return Response(_adapter(row))


def _attempt_identities(alias: str, scope: AttemptAuthority) -> list[dict[str, Any]]:
    kind = scope.job.kind
    if kind not in {"CLEANUP", "TEST"}:
        return []
    attempt = scope.attempt
    snapshot = json.loads(
        read_native_artifact(alias, attempt.workspace_id, attempt.snapshot_hash).content
    )
    environment = snapshot["environment"]
    fixture = environment.get("fixtureIdentity")
    roles = (
        [role for role in environment["roles"] if role["roleKey"] == snapshot["roleKey"]]
        if kind == "TEST"
        else []
    )
    if fixture:
        roles.append(fixture)
    return roles


class _ResolveCredential(NativeMachineAPIView):
    """Deliver only the exact credential version of a frozen identity to the current device and activated Attempt."""

    config: Settings | None = None
    # This endpoint's legacy machine protocol authorizes by explicit device, lease, and fence proof; Origin carries no
    # permission.
    check_machine_origin = False

    def post(self, request: Request, attempt_id: str) -> Response:
        """Authenticate the active Attempt before resolving the frozen credential version."""
        scope = require_native_attempt(request, attempt_id, native_attempt_header_proof(request))
        alias = native_state(request).alias
        identities = _attempt_identities(alias, scope)
        data = self.body(request, "CredentialResolveRequest", _ResolveCredentialRequest)
        if not (
            scope.job.state != "CANCEL_REQUESTED"
            # The device binding has been read from the database, and Django resolves the foreign key to the current
            # device record for checking delivery trust state in the same transaction.
            and scope.binding.runtime.trust_status == "MANAGED"  # pylint: disable=no-member
            and scope.binding.allow_credential_delivery
            and scope.attempt.lease_expires_at > now()
        ):
            raise Problem(
                403, "CREDENTIAL_GRANT_DENIED", "Current managed device authorization is required"
            )
        secret, version = data["secretRef"], data["versionId"]
        identities = [
            role
            for role in identities
            if role["secretRef"] == secret and role["secretVersionId"] == version
        ]
        if not identities:
            raise Problem(
                403, "CREDENTIAL_NOT_ASSIGNED", "Credential is not assigned to this Attempt"
            )
        workspace_id = scope.workspace.business_id
        freeze_native_identities(alias, workspace_id, identities)
        row = (
            CredentialVersionRow.objects.using(alias)
            .select_for_update()
            .get(workspace_id=workspace_id, secret_ref=secret, business_id=version)
        )
        if row.revoked:
            raise Problem(409, "CREDENTIAL_REVOKED", "Credential version is revoked")
        assert self.config is not None
        value = configured_keyring(self.config).decrypt(
            workspace_id, secret, version, EncryptedValue(row.key_id, row.nonce, row.ciphertext)
        )
        return Response({"secretRef": secret, "versionId": version, "value": value})


def credential_views(config: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register employee credential administration and fixed device resolution operations."""
    credentials, adapters = _Credentials.as_view(config=config), _AuthAdapters.as_view()
    return {
        ("credentials", "GET"): credentials,
        ("credentials", "POST"): credentials,
        ("credential-versions", "POST"): _Rotate.as_view(config=config),
        ("credential-revoke", "POST"): _RevokeCredential.as_view(),
        ("credential-resolve", "POST"): _ResolveCredential.as_view(config=config),
        ("auth-adapters", "GET"): adapters,
        ("auth-adapters", "POST"): adapters,
        ("auth-adapter-revoke", "POST"): _RevokeAdapter.as_view(),
    }
