"""Resource snapshots and actual data reads validate credential and auth adapter references.

The check runs in the current transaction.
"""

from hashlib import sha256
from typing import Any

from cryptography.exceptions import InvalidTag
from django.db.models import F

from srv.core.contracts import canonical_bytes, validate_schema
from srv.credentials.models import AuthAdapterRow, CredentialVersionRow
from srv.credentials.crypto import EncryptedValue
from srv.credentials.service import configured_keyring
from srv.resources.datasets.policy import DatasetBinding, bind_connection, unavailable
from srv.core.problem import Problem
from srv.config.settings import Settings


def require_active_draft_references(alias: str, workspace_id: str, content: dict[str, Any]) -> None:
    """Batch recheck tool draft direct version references.

    They must belong to the current workspace and an active parent resource, and the published kind
    must match the reference.
    """
    from srv.resources.models import ResourceVersionRow
    from srv.resources.services.resource import asset_references

    references = set(asset_references(content))
    if not references:
        return
    existing = (
        ResourceVersionRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            resource__workspace_id=workspace_id,
            resource__kind=F("kind"),
            business_id__in={identifier for identifier, _ in references},
        )
        .exclude(resource__status="ARCHIVED")
    )
    if not references <= set(existing.values_list("business_id", "kind")):
        raise Problem(
            422, "AGENT_RESOURCE_REFERENCE_INVALID", "A referenced published version is unavailable"
        )


def authorize_native_dataset(
    alias: str,
    settings: Settings,
    workspace_id: str,
    user_id: str,
    environment_id: str | None,
    dataset: dict[str, Any],
    *,
    resolve: bool = False,
    service_account: bool = False,
) -> DatasetBinding:
    """Check the current binding and key approval identity.

    Decrypt ciphertext only for actual data fetching.
    """
    bound = bind_connection(
        settings.dataset_connections,
        workspace_id,
        user_id,
        environment_id,
        dataset,
        service_account=service_account,
    )
    auth = dataset["source"]["auth"]
    material: dict[tuple[str, str], object] = {}
    if auth["kind"] != "NONE":
        key = (auth["secretRef"], auth["secretVersionId"])
        revisions = CredentialVersionRow.objects.using(alias).filter(
            workspace_id=workspace_id,
            secret_ref=key[0],
            business_id=key[1],
            revoked=False,
        )
        if not resolve:
            revisions = revisions.only("allowed_identity_ids")
        row = revisions.first()
        if row is None or bound.connection.identity_id not in row.allowed_identity_ids:
            raise unavailable()
        if resolve:
            try:
                value = configured_keyring(settings).decrypt(
                    workspace_id,
                    *key,
                    EncryptedValue(row.key_id, row.nonce, row.ciphertext),
                )
            except (ValueError, InvalidTag):
                raise unavailable() from None
            if not isinstance(value, dict) or (
                auth["kind"] != "BASIC" and type(value.get("value")) is not str
            ):
                raise unavailable()
            material[key] = value if auth["kind"] == "BASIC" else value["value"]

    def secret(ref: str, version_id: str) -> object:
        if (ref, version_id) not in material:
            raise unavailable()
        return material[ref, version_id]

    return bound, secret


def freeze_native_identities(
    alias: str,
    workspace_id: str,
    roles: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Lock the adapter first, then lock credential scopes in reference order and freeze public configuration."""
    adapters = (
        AuthAdapterRow.objects.using(alias).select_for_update().filter(workspace_id=workspace_id)
    )
    result: list[dict[str, Any]] = []
    for version in sorted({role["authAdapterVersionId"] for role in roles}):
        adapter = adapters.filter(business_id=version).first()
        if adapter is None or adapter.revoked:
            raise Problem(422, "AUTH_ADAPTER_UNAVAILABLE", "Authentication adapter is unavailable")
        if (
            validate_schema("AuthAdapterConfigV1", adapter.configuration)
            or sha256(canonical_bytes(adapter.configuration)).hexdigest() != adapter.content_hash
        ):
            raise Problem(422, "AUTH_ADAPTER_INVALID", "Authentication adapter is invalid")
        result.append(
            {
                "workspaceId": workspace_id,
                "versionId": adapter.business_id,
                "configuration": adapter.configuration,
                "contentHash": adapter.content_hash,
            }
        )
    credentials = (
        CredentialVersionRow.objects.using(alias)
        .select_for_update()
        .filter(workspace_id=workspace_id)
    )
    for role in sorted(roles, key=lambda item: (item["secretRef"], item["secretVersionId"])):
        credential = (
            credentials.filter(secret_ref=role["secretRef"], business_id=role["secretVersionId"])
            .only(
                "revoked",
                "allowed_identity_ids",
            )
            .first()
        )
        if credential is None:
            raise Problem(422, "CREDENTIAL_NOT_FOUND", "Credential reference is unavailable")
        if credential.revoked:
            raise Problem(409, "CREDENTIAL_REVOKED", "Credential version is revoked")
        allowed = role.get("allowedIdentityIds")
        if not allowed or not set(allowed) <= set(credential.allowed_identity_ids):
            raise Problem(
                422,
                "IDENTITY_NOT_ALLOWED",
                "Explicit allowed identities must match credential scope",
            )
    return result
