"""Own workspace evidence configuration and the write-only connections it uses."""

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypedDict
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from django.db.models import QuerySet
from django.db.models.functions import Lower

from srv.core.problem import Problem
from srv.credentials.crypto import EncryptedValue
from srv.credentials.service import EVIDENCE_CONNECTION_PURPOSE, configured_keyring
from srv.operations.domain_audit_orm import record_domain_audit
from srv.quality import configured_log_reader, database_reader, repository_checkout
from srv.quality.database_configuration import validate_database_policy
from srv.quality.models import EvidenceConnectionRow
from srv.quality.system_log_sources import SystemLogSourceError
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.config.settings import Settings

LOG_KINDS = frozenset({"LOCAL", "ELK", "SSH"})
KINDS = LOG_KINDS | {"GIT", "DATABASE"}
_MAX_CONNECTIONS = 32
_TOKEN = re.compile(r"[!-~]{1,4096}")
_KEY = re.compile(
    r"-----BEGIN OPENSSH PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END OPENSSH PRIVATE KEY-----\s*"
)


def connection_rows(alias: str, workspace: str) -> QuerySet[EvidenceConnectionRow]:
    """Select live connections belonging to the specified workspace."""
    return EvidenceConnectionRow.objects.using(alias).filter(workspace_id=workspace, deleted=False)


def connection_row(alias: str, workspace: str, identifier: str) -> EvidenceConnectionRow:
    """Resolve the connection within its owning workspace."""
    row = connection_rows(alias, workspace).filter(business_id=identifier.lower()).first()
    if row is None:
        raise Problem(
            404, "EVIDENCE_CONNECTION_NOT_FOUND", "Workspace evidence connection not found"
        )
    return row


def connection_data(row: EvidenceConnectionRow) -> dict[str, Any]:
    """Project connection metadata through an explicit allowlist."""
    return {
        "id": row.business_id,
        "name": row.name,
        "kind": row.kind,
        "enabled": row.enabled,
        "settings": row.configuration,
        "revision": row.revision,
        "credentialConfigured": row.credential_version is not None,
    }


def connection_page(
    alias: str, workspace: str, page: Page, *, kind: str | None = None, logs: bool = False
) -> dict[str, Any]:
    """Page metadata after applying the workspace and kind filters."""
    if kind is not None and logs:
        raise Problem(400, "INVALID_FILTER", "Choose one evidence connection filter")
    rows = connection_rows(alias, workspace)
    if kind is not None:
        rows = rows.filter(kind=kind)
    elif logs:
        rows = rows.filter(kind__in=LOG_KINDS)
    if page.q:
        rows = rows.alias(name_query=Lower("name")).filter(name_query__contains=page.q.lower())
    total = rows.count()
    offset = (page.page - 1) * page.size
    current = rows.defer("key_id", "nonce", "ciphertext").order_by(*page.ordering())[
        offset : offset + page.size
    ]
    return page.result([connection_data(row) for row in current], total)


def _destination(kind: str, config: dict[str, Any]) -> tuple[Any, ...]:
    """Permit retaining an existing secret only for the same credential recipient and identity."""
    if kind == "DATABASE":
        fields = ("engine", "host", "port", "database", "username", "authDatabase", "replicaSet")
        return (kind, *(config.get(key) for key in fields))
    if kind == "SSH":
        return (kind, config["host"], config["port"], config["username"])
    if kind == "GIT":
        return (kind, config["url"], config["auth"], config.get("username", ""))
    if kind == "ELK":
        return (kind, config["url"], config.get("auth", "API_KEY"), config.get("username"))
    return (kind, config.get("url"))


def _validate_destination(settings: "Settings", kind: str, config: dict[str, Any]) -> None:
    try:
        if kind == "DATABASE":
            database_reader.validate_database_destination(settings, config)
        elif kind == "GIT":
            repository_checkout.validate_repository_destination(
                config,
                https_origins=settings.quality_evidence_https_origins,
                ssh_hosts=settings.quality_evidence_ssh_hosts,
            )
        else:
            configured_log_reader.validate_log_destination(
                kind,
                config,
                roots=settings.quality_log_roots,
                https_origins=settings.quality_evidence_https_origins,
                ssh_hosts=settings.quality_evidence_ssh_hosts,
            )
    except ValueError:
        raise Problem(
            400,
            "EVIDENCE_DESTINATION_FORBIDDEN",
            "The evidence destination is invalid or not approved",
        ) from None


def _credential_changes(
    settings: "Settings", row: EvidenceConnectionRow, change: dict[str, Any]
) -> dict[str, Any]:
    config = change["settings"]
    auth = config.get("auth")
    ssh_key = row.kind == "SSH" or auth == "SSH_KEY"
    required = row.kind == "DATABASE" or ssh_key or auth in {"HTTPS_TOKEN", "API_KEY", "BASIC"}
    forbidden = row.kind == "LOCAL" or auth == "NONE"
    retain = (
        "secret" not in change
        and row.credential_version is not None
        and _destination(row.kind, row.configuration) == _destination(row.kind, config)
    )
    secret = change.get("secret")
    if retain:
        return {}
    if secret is None:
        if required:
            raise Problem(
                400, "EVIDENCE_CONNECTION_CREDENTIAL_REQUIRED", "Enter this connection's credential"
            )
        return {"credential_version": None, "key_id": None, "nonce": None, "ciphertext": None}
    if row.kind == "DATABASE":
        valid = bool(secret.strip()) and len(secret) <= 4096 and "\x00" not in secret
    elif row.kind == "ELK":
        valid = configured_log_reader.valid_elk_credential(config, secret)
    else:
        valid = bool((_KEY if ssh_key else _TOKEN).fullmatch(secret))
    if forbidden or not valid:
        raise Problem(
            400, "EVIDENCE_CONNECTION_CREDENTIAL_INVALID", "Invalid connection credential"
        )
    version = str(uuid4())
    encrypted = configured_keyring(settings, purpose=EVIDENCE_CONNECTION_PURPOSE).encrypt(
        row.workspace_id, row.business_id, version, secret
    )
    return {
        "credential_version": version,
        "key_id": encrypted.key_id,
        "nonce": encrypted.nonce,
        "ciphertext": encrypted.ciphertext,
    }


@dataclass(frozen=True)
class ConnectionTarget:
    """Select a workspace collection or an existing member for a revision-checked write."""

    workspace: str
    identifier: str | None = None


def write_connection(
    alias: str,
    settings: "Settings",
    target: ConnectionTarget,
    employee: str,
    change: dict[str, Any],
) -> dict[str, Any]:
    """Save one revision under the installation lock with its audit entry."""
    workspace, identifier = target.workspace, target.identifier
    actor = "USER:" + employee
    if identifier is not None:
        row = connection_row(alias, workspace, identifier)
        if row.revision != change["revision"]:
            raise Problem(
                409, "EVIDENCE_CONNECTION_CONFLICT", "Reload the current connection revision"
            )
        if row.kind != change["kind"]:
            raise Problem(
                400, "EVIDENCE_CONNECTION_KIND_IMMUTABLE", "Create a connection for this kind"
            )
    else:
        if connection_rows(alias, workspace).count() >= _MAX_CONNECTIONS:
            raise Problem(409, "EVIDENCE_CONNECTION_LIMIT", "Too many evidence connections")
        row = EvidenceConnectionRow(
            business_id=str(uuid4()), workspace_id=workspace, kind=change["kind"], created_by=actor
        )
    name = change["name"].strip()
    if not name or re.search(r"[\x00-\x1f\x7f-\x9f]", name):
        raise Problem(400, "EVIDENCE_CONNECTION_NAME_INVALID", "Enter a valid connection name")
    config = change["settings"]
    if identifier is not None and row.kind == "ELK" and not {"auth", "username"} & config.keys():
        # Older clients omit both fields. Preserve the recorded authentication mode and recipient.
        config = {
            **config,
            **{
                field: row.configuration[field]
                for field in ("auth", "username")
                if field in row.configuration
            },
        }
        change = {**change, "settings": config}
    disabling = (
        identifier is not None
        and not change["enabled"]
        and config == row.configuration
        and "secret" not in change
    )
    if not disabling:
        if row.kind == "DATABASE":
            validate_database_policy(alias, workspace, config)
        _validate_destination(settings, row.kind, config)
    values = _credential_changes(settings, row, change)
    row.name = name
    row.configuration = config
    row.enabled = change["enabled"]
    row.updated_by = actor
    for column, value in values.items():
        setattr(row, column, value)
    if identifier is not None:
        row.revision += 1
    row.save(using=alias, force_insert=identifier is None)
    record_domain_audit(
        alias,
        actor,
        (
            "workspace.evidence_connection.created"
            if identifier is None
            else "workspace.evidence_connection.updated"
        ),
        row.business_id,
        actor_id=employee,
        workspace_id=workspace,
    )
    return connection_data(row)


@dataclass(frozen=True)
class Connection:
    """Keep secret material out of serializable projections and diagnostics."""

    id: str
    workspace: str
    name: str
    kind: str
    revision: int
    configuration: dict[str, Any] = field(repr=False)
    secret: str | None = field(repr=False)


def open_connection(settings: "Settings", row: EvidenceConnectionRow) -> Connection:
    """Decrypt the credential for this specific connection revision."""
    secret = None
    if row.credential_version is not None:
        assert row.key_id is not None and row.nonce is not None and row.ciphertext is not None
        try:
            secret = configured_keyring(settings, purpose=EVIDENCE_CONNECTION_PURPOSE).decrypt(
                row.workspace_id,
                row.business_id,
                row.credential_version,
                EncryptedValue(row.key_id, bytes(row.nonce), bytes(row.ciphertext)),
            )
        except (InvalidTag, ValueError):
            raise Problem(
                409, "EVIDENCE_CREDENTIAL_UNAVAILABLE", "Connection credential unavailable"
            ) from None
    return Connection(
        row.business_id,
        row.workspace_id,
        row.name,
        row.kind,
        row.revision,
        row.configuration,
        secret,
    )


def require_current_connection(alias: str, connection: Connection) -> EvidenceConnectionRow:
    """Reject evidence collected with a superseded connection revision."""
    row = connection_row(alias, connection.workspace, connection.id)
    if row.revision != connection.revision:
        raise Problem(
            409, "EVIDENCE_CONNECTION_CONFLICT", "Connection changed during the operation"
        )
    return row


async def repository_evidence(
    settings: "Settings",
    connection: Connection,
    path: str | None = None,
    *,
    start_line: int = 1,
    expected_commit: str | None = None,
) -> dict[str, Any]:
    """Read bounded evidence from the configured repository checkout."""
    base = (
        Path(settings.quality_git_checkout_root)
        if settings.quality_git_checkout_root
        else Path(settings.artifact_directory).absolute().parent / "git-evidence"
    )
    try:
        return await repository_checkout.inspect_repository(
            connection.configuration,
            connection.secret,
            directory=base / connection.workspace / connection.id,
            https_origins=settings.quality_evidence_https_origins,
            ssh_hosts=settings.quality_evidence_ssh_hosts,
            path=path,
            start_line=start_line,
            expected_commit=expected_commit,
        )
    except repository_checkout.RepositoryCheckoutError as error:
        raise Problem(502, error.code, "Git evidence is unavailable") from None


class LogReadPolicy(TypedDict):
    """Installation-approved destinations and trust for workspace log reads."""

    roots: list[str]
    https_origins: list[str]
    ssh_hosts: dict[str, str]
    ca_bundle: str | None


def log_read_policy(settings: "Settings") -> LogReadPolicy:
    """Project the log-specific installation settings used by checks and collection."""
    return LogReadPolicy(
        roots=settings.quality_log_roots,
        https_origins=settings.quality_evidence_https_origins,
        ssh_hosts=settings.quality_evidence_ssh_hosts,
        ca_bundle=settings.quality_elk_ca_bundle,
    )


async def check_connection(settings: "Settings", connection: Connection) -> dict[str, str]:
    """Verify access to the configured repository or log source."""
    if connection.kind == "DATABASE":
        try:
            return await database_reader.check_database_connection(
                settings, connection.configuration, connection.secret
            )
        except ValueError:
            raise Problem(
                502, "DATABASE_EVIDENCE_UNAVAILABLE", "Cannot read the configured database"
            ) from None
    if connection.kind == "GIT":
        result = await repository_evidence(settings, connection)
        return {"status": "OK", "commit": result["commit"]}
    try:
        await configured_log_reader.check_configured_log(
            connection.kind,
            connection.configuration,
            connection.secret,
            **log_read_policy(settings),
        )
    except SystemLogSourceError as error:
        raise Problem(502, error.code, "Cannot read the configured log source") from None
    return {"status": "OK"}
