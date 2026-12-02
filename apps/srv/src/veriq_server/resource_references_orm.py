"""资源快照和实际数据读取在当前事务校验凭据及认证适配器引用。"""

from hashlib import sha256
from typing import Any

from cryptography.exceptions import InvalidTag

from .contracts import canonical_bytes, validate_schema
from .control_orm import AuthAdapterRow, CredentialVersionRow
from .credentials.crypto import EncryptedValue
from .credentials.service import configured_keyring
from .datasets.policy import DatasetBinding, bind_connection, unavailable
from .service import Problem
from .settings import Settings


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
    """检查当前绑定与密钥批准身份，仅为实际取数解封密文。"""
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
    """先锁定适配器，再按引用顺序锁定凭据范围，冻结公开配置。"""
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
