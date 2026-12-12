"""VeriQ shutdown backups freeze all tables at one state with a MySQL global read lock.

Backups also save real artifacts and the effective key configuration; restore only targets an explicitly migrated empty
target, and the failure marker is cleared only when versions, digests, keys, and business references all match.
"""

from __future__ import annotations

import asyncio
import json
import os
from collections import defaultdict
from collections.abc import Callable, Generator, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from threading import Event
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

from django.db import DatabaseError, connections, transaction
from django.db.backends.base.base import BaseDatabaseWrapper

from srv import __version__
from srv.config.published_site import load_published_site
from srv.config.settings import Settings, operator_config_values
from srv.core.file_volume import check_volume, sync_directory
from srv.core.outbound import s3_operation
from srv.migrations.mysql_initial import AUDITED_TABLE, RECORDER_TABLE
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.persistence.migrate import _migration_lock_name
from srv.persistence.schema_integrity import (
    expected_tables,
    inspect_schema_integrity,
    installed_heads,
    packaged_heads,
    witness_tables,
)
from srv.persistence.witness_restore import restore_witness_rows
from srv.resources.snapshot_io import (
    copy_tree,
    decode_value,
    encode_value,
    file_digest,
    inventory,
    private_file,
    safe_snapshot_file,
)
from srv.resources.snapshot_queries import (
    live_s3_artifacts,
    optional_snapshot_value,
    snapshot_insert,
    snapshot_rows,
)
from srv.resources.snapshot_versions import (
    decode_version_rows,
    restore_version_rows,
)

if TYPE_CHECKING:
    import mypy_boto3_s3.client

    from srv.persistence.db import Database


_BACKUP_FORMAT = "veriq-backup-2"


async def _run_maintenance[Result](
    alias: str,
    operation: Callable[[Callable[[], None]], Result],
) -> Result:
    """Notify the original maintenance thread to exit on cancellation.

    Propagate cancellation only after it rolls back and releases the original physical lock, preventing a committed
    restore after the background execution was interrupted.
    """
    stopped = Event()

    def check_cancelled() -> None:
        if stopped.is_set():
            raise ValueError("MAINTENANCE_CANCELLED")

    worker = asyncio.create_task(run_orm_connection(alias, lambda: operation(check_cancelled)))
    try:
        return await asyncio.shield(worker)
    except asyncio.CancelledError:
        stopped.set()
        try:
            await asyncio.shield(worker)
        # Preserve CancelledError after the maintenance worker releases its connection.
        except Exception:  # pylint: disable=broad-exception-caught
            pass
        raise


@contextmanager
def maintenance_connection(alias: str, *, freeze: bool) -> Iterator[BaseDatabaseWrapper]:
    """Backup and restore hold the same migration named lock on the original physical Django session.

    Backup additionally freezes the real database. Connection identity is checked during release, a cleanup state that
    cannot be confirmed is rejected as success, and a driver error must not switch sessions and then claim the original
    lock was released.
    """
    connection = connections[alias]
    connection.ensure_connection()
    physical = connection.connection
    with connection.cursor() as cursor:
        cursor.execute("SELECT DATABASE(), CONNECTION_ID()")
        database, owner = cursor.fetchone()
        name = _migration_lock_name(database)
        cursor.execute("SELECT GET_LOCK(%s, 0)", [name])
        if cursor.fetchone() != (1,):
            raise ValueError("MAINTENANCE_BUSY")
    frozen = False
    failed: BaseException | None = None
    try:
        if freeze:
            with connection.cursor() as cursor:
                cursor.execute("SET SESSION lock_wait_timeout=60")
                cursor.execute("FLUSH TABLES WITH READ LOCK")
                frozen = True
        yield connection
    except BaseException as error:
        failed = error
        raise
    finally:
        try:
            if connection.connection is not physical:
                raise ValueError("MAINTENANCE_CONNECTION_LOST")
            with connection.cursor() as cursor:
                cursor.execute("SELECT CONNECTION_ID()")
                if cursor.fetchone() != (owner,):
                    raise ValueError("MAINTENANCE_CONNECTION_LOST")
                if frozen:
                    cursor.execute("UNLOCK TABLES")
                cursor.execute("SELECT RELEASE_LOCK(%s)", [name])
                if cursor.fetchone() != (1,):
                    raise ValueError("MAINTENANCE_UNLOCK_UNCONFIRMED")
        except (DatabaseError, ValueError) as error:
            code = (
                error.args[0] if isinstance(error, ValueError) else "MAINTENANCE_UNLOCK_UNCONFIRMED"
            )
            if failed is None:
                raise ValueError(code) from None
            failed.add_note(str(code))


def installed_tables(connection: BaseDatabaseWrapper) -> dict[str, tuple[str, ...]]:
    """Validate the target MySQL version, Django migration records, and current physical definitions.

    Then read the exact column order of each backup table. Framework and application records are validated only on the
    target and not rewritten from the restore source; VeriQ version rows with original audit are still backed up with
    other application tables.
    """
    declared = expected_tables()
    with connection.cursor() as cursor:
        cursor.execute("SELECT VERSION()")
        version = str(cursor.fetchone()[0])
        if not version.startswith("8.4.") or "mariadb" in version.lower():
            raise ValueError("MYSQL_VERSION_UNSUPPORTED")
        if installed_heads(connection) != packaged_heads():
            raise ValueError("SCHEMA_VERSION_INCOMPATIBLE")
        cursor.execute(
            "SELECT TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES "
            "WHERE TABLE_SCHEMA=DATABASE()"
        )
        types = dict(cursor.fetchall())
        if set(types) != declared | {RECORDER_TABLE} or set(types.values()) != {"BASE TABLE"}:
            raise ValueError("SCHEMA_TABLE_SET_INCOMPATIBLE")
        if inspect_schema_integrity(connection, declared):
            raise ValueError("SCHEMA_DEFINITION_INCOMPATIBLE")
        cursor.execute(
            "SELECT TABLE_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
            "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME<>%s "
            "ORDER BY TABLE_NAME, ORDINAL_POSITION",
            [RECORDER_TABLE],
        )
        fields: dict[str, list[str]] = defaultdict(list)
        for name, column in cursor.fetchall():
            fields[name].append(column)
    return {name: tuple(columns) for name, columns in fields.items()}


def _next_id(value: object, error: str) -> int:
    """Validate that the backup's and target table's next auto-increment value is a positive signed BIGINT.

    Rejecting booleans and values that cannot be written back to the target.
    """
    if (not isinstance(value, int) or isinstance(value, bool)) or not 1 <= value < 2**63:
        raise ValueError(error)
    return value


def _current_auto_increments(connection: BaseDatabaseWrapper, tables: set[str]) -> dict[str, int]:
    """Read the real auto-increment boundaries in the same database session.

    Disable the current connection's table statistics cache, and restore its configuration when reading finishes.
    """
    with connection.cursor() as cursor:
        cursor.execute("SELECT @@SESSION.information_schema_stats_expiry")
        expiry = cursor.fetchone()[0]
        cursor.execute("SET SESSION information_schema_stats_expiry=0")
        try:
            cursor.execute(
                "SELECT TABLE_NAME,AUTO_INCREMENT FROM INFORMATION_SCHEMA.TABLES "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME<>%s",
                [RECORDER_TABLE],
            )
            rows = cursor.fetchall()
        finally:
            cursor.execute("SET SESSION information_schema_stats_expiry=%s", [expiry])
    if {name for name, _ in rows} != tables:
        raise ValueError("SCHEMA_TABLE_SET_INCOMPATIBLE")
    return {name: _next_id(value, "SCHEMA_AUTO_INCREMENT_INVALID") for name, value in rows}


def _snapshot_auto_increments(entries: object) -> dict[str, int]:
    """Validate the auto-increment boundaries of each archive table before connecting to the target.

    Only the passed range is used for the separate MySQL DDL step.
    """
    if not isinstance(entries, dict) or any(
        not isinstance(entry, dict) for entry in entries.values()
    ):
        raise ValueError("BACKUP_AUTO_INCREMENT_INVALID")
    return {
        name: _next_id(entry.get("nextId"), "BACKUP_AUTO_INCREMENT_INVALID")
        for name, entry in entries.items()
    }


def _raise_auto_increment_floors(connection: BaseDatabaseWrapper, archived: dict[str, int]) -> None:
    """Hold the maintenance lock while raising the empty database's auto-increment counters.

    Keeping any existing higher value. ALTER commits implicitly, so do it before restoring business rows to avoid
    affecting data transaction atomicity.
    """
    current = _current_auto_increments(connection, set(archived))
    quote = connection.ops.quote_name
    with connection.cursor() as cursor:
        for name, next_id in sorted(archived.items()):
            if next_id > current[name]:
                cursor.execute(f"ALTER TABLE {quote(name)} AUTO_INCREMENT=%s", [next_id])


def _require_valid_snapshot_references(
    connection: BaseDatabaseWrapper,
    witnesses: frozenset[str],
) -> None:
    """Check each verified composite foreign key one by one, ensuring all foreign keys are restored effectively.

    Derived row numbers referenced by other records were never reassigned.
    """
    quote = connection.ops.quote_name
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME "
            "FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() "
            "AND REFERENCED_TABLE_SCHEMA=DATABASE() "
            "ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION"
        )
        references: dict[tuple[str, str, str], list[tuple[str, str]]] = defaultdict(list)
        for source, name, local, target, remote in cursor.fetchall():
            if target in witnesses and remote == "id":
                raise ValueError("BACKUP_WITNESS_ID_REFERENCE_UNSUPPORTED")
            references[source, name, target].append((local, remote))
        for (source, _, target), columns in references.items():
            nonnull = " AND ".join(f"child.{quote(local)} IS NOT NULL" for local, _ in columns)
            matched = " AND ".join(
                f"parent.{quote(remote)}=child.{quote(local)}" for local, remote in columns
            )
            cursor.execute(
                f"SELECT 1 FROM {quote(source)} child WHERE {nonnull} "
                f"AND NOT EXISTS (SELECT 1 FROM {quote(target)} parent WHERE {matched}) LIMIT 1"
            )
            if cursor.fetchone() is not None:
                raise ValueError("BACKUP_FOREIGN_KEY_INVALID")


def require_quiescent(connection: BaseDatabaseWrapper) -> None:
    """Beyond the shutdown declaration, also check the database for in-flight tasks, isolated capacity.

    Unfinished publications, and exports; these states may still be written by external processes, so pausing the HTTP
    service alone cannot prove artifacts are stable, and any one of them rejects the backup.
    """
    checks = (
        ("veriq_attempts", "phase<>'FINISHED' OR capacity_state<>'RELEASED'"),
        ("veriq_resource_leases", "state<>'RELEASED'"),
        (
            "veriq_jobs",
            "has_server_compile_expires_at=1 AND server_compile_expires_at>UTC_TIMESTAMP(6)",
        ),
        ("veriq_artifact_publications", "state='PENDING'"),
        ("veriq_bundle_exports", "state='IN_PROGRESS'"),
        ("veriq_ai_generations", "status IN ('RUNNING','IN_PROGRESS','PENDING')"),
    )
    with connection.cursor() as cursor:
        for name, predicate in checks:
            cursor.execute(f"SELECT 1 FROM {name} WHERE {predicate} LIMIT 1")
            if cursor.fetchone() is not None:
                raise ValueError("ACTIVE_STATE_REQUIRES_RECONCILIATION")


def key_fingerprints(settings: Settings) -> dict[str, str]:
    """Compute digests of effective keys only for compatibility comparison.

    The complete configuration is written only to the private backup payload and never logged. The key identifier and
    bytes both participate in the comparison, preventing a same-name key from being wrongly replaced and restoring an
    undecryptable database.
    """
    values = {**settings.previous_master_keys, settings.master_key_id: settings.master_key}
    return {
        key: sha256(bytes.fromhex(value.get_secret_value())).hexdigest()
        for key, value in values.items()
    }


def s3_client(settings: Settings) -> "mypy_boto3_s3.client.S3Client":
    """Create a real client only when S3 records actually exist in the backup or restore explicitly allows bucket.

    Inventory checks; operations use the existing boto3 dependency and bounded network timeouts and do not change the
    permission defaults of the business storage adapter or readiness strategy.

    The bucket name of the same configuration object has been checked before the factory returns; later request type
    conversions only express the string constraint established by that check.
    """
    # File-only recovery does not initialize the S3 client or its dependent transport.
    # pylint: disable=import-outside-toplevel
    import boto3
    from botocore.config import Config

    if not settings.artifact_s3_bucket:
        raise ValueError("S3_CONFIGURATION_REQUIRED")
    return boto3.client(
        "s3",
        endpoint_url=settings.artifact_s3_endpoint,
        region_name=settings.artifact_s3_region,
        config=Config(connect_timeout=5, read_timeout=30, retries={"total_max_attempts": 1}),
    )


async def backup(
    db: Database,
    settings: Settings,
    destination: Path,
    *,
    services_stopped: bool,
    configuration_path: Path,
) -> str:
    """After the operator confirms all write services are stopped, stream-export all real tables.

    External bytes within the same global read-lock window and save the effective configuration, signing private key,
    and engine inventory; the completion manifest is written and the digest returned only after all payloads are synced.
    """
    if not services_stopped or not destination.is_absolute() or destination.exists():
        raise ValueError("BACKUP_REQUIRES_QUIESCENT_NEW_ABSOLUTE_DIRECTORY")
    alias = orm_alias(db.settings)
    return await _run_maintenance(
        alias,
        lambda check_cancelled: _backup(
            alias,
            settings,
            destination,
            configuration_path,
            check_cancelled,
        ),
    )


def _backup(
    alias: str,
    settings: Settings,
    destination: Path,
    configuration_path: Path,
    check_cancelled: Callable[[], None],
) -> str:
    if destination.exists():
        raise ValueError("BACKUP_REQUIRES_QUIESCENT_NEW_ABSOLUTE_DIRECTORY")
    artifact_root = Path(settings.artifact_directory).absolute()
    if artifact_root == destination or artifact_root in destination.parents:
        raise ValueError("BACKUP_DESTINATION_INSIDE_ARTIFACT_ROOT")
    check_cancelled()
    with maintenance_connection(alias, freeze=True) as connection:
        metadata = installed_tables(connection)
        require_quiescent(connection)
        requires_volume = _verify_backup_volume(connection, artifact_root)
        tables = _archive_tables(connection, metadata, destination, check_cancelled)
        material = _archive_materials(settings, destination, configuration_path)
        if (artifact_root / ".veriq-restore-incomplete").exists():
            raise ValueError("RESTORE_INCOMPLETE")
        if requires_volume:
            copy_tree(artifact_root, destination / "file-artifacts")
        s3_objects, tombstones = _archive_s3(connection, settings, destination, check_cancelled)
        site = load_published_site(settings)
        manifest = {
            "format": _BACKUP_FORMAT,
            "serverVersion": __version__,
            "schemaHeads": list(packaged_heads()),
            "buildInfo": site.build_info if site else None,
            "tables": tables,
            "materials": material,
            "keyFingerprints": key_fingerprints(settings),
            "signingKeyFingerprint": sha256(
                bytes.fromhex(settings.signing_key.get_secret_value())
            ).hexdigest(),
            "artifactBackend": settings.artifact_backend,
            "s3Objects": s3_objects,
            "s3Tombstones": sorted(tombstones),
            "files": inventory(destination),
        }
        check_cancelled()
        private_file(
            destination / "manifest.json", (json.dumps(manifest, indent=2) + "\n").encode()
        )
        sync_directory(destination)
    return file_digest(destination / "manifest.json")


def _verify_backup_volume(connection: BaseDatabaseWrapper, artifact_root: Path) -> bool:
    """Verify the configured artifact volume belongs to this installation before reading its bytes."""
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT IF(has_file_volume_id, file_volume_id, '') FROM veriq_installation "
            "WHERE singleton_key=1 AND (EXISTS (SELECT 1 FROM veriq_artifacts "
            "WHERE storage_backend='FILE' AND NOT has_expired_at) OR EXISTS "
            "(SELECT 1 FROM veriq_artifact_deletions WHERE storage_backend='FILE' AND NOT has_deleted_at))"
        )
        row = cursor.fetchone()
    if row is None:
        return False
    check_volume(artifact_root, row[0])
    return True


def _archive_tables(
    connection: BaseDatabaseWrapper,
    metadata: dict[str, tuple[str, ...]],
    destination: Path,
    check_cancelled: Callable[[], None],
) -> dict[str, Any]:
    """Write the frozen table rows and their sequence floors under the backup's read lock."""
    next_ids = _current_auto_increments(connection, set(metadata))
    witnesses = witness_tables()
    destination.mkdir(mode=0o700, parents=False)
    tables = {}
    for name, columns in metadata.items():
        check_cancelled()
        path = destination / "tables" / (name + ".jsonl")
        path.parent.mkdir(mode=0o700, exist_ok=True)
        count = 0
        with os.fdopen(
            os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8"
        ) as stream:
            statement = f"SELECT * FROM {connection.ops.quote_name(name)}"
            if name in witnesses:
                statement += " ORDER BY source_row_id"
            with closing(snapshot_rows(connection, statement)) as rows:
                for row in rows:
                    check_cancelled()
                    stream.write(
                        json.dumps(
                            {key: encode_value(value) for key, value in row.items()},
                            separators=(",", ":"),
                        )
                        + "\n"
                    )
                    count += 1
            stream.flush()
            os.fsync(stream.fileno())
        tables[name] = {
            "file": path.relative_to(destination).as_posix(),
            "rows": count,
            "columns": list(columns),
            "nextId": next_ids[name],
        }
    sync_directory(destination / "tables")
    return tables


def _archive_materials(
    settings: Settings, destination: Path, configuration_path: Path
) -> dict[str, str]:
    """Archive the effective configuration and verified private installation files."""
    private_file(
        destination / "configuration.json",
        (json.dumps(operator_config_values(settings.model_dump()), indent=2) + "\n").encode(),
    )
    material = {}
    installation_secret = configuration_path.with_suffix(".installation-secret")
    if installation_secret.exists():
        if (
            installation_secret.is_symlink()
            or not installation_secret.is_file()
            or installation_secret.stat().st_size > 256
        ):
            raise ValueError("INSTALLATION_SECRET_UNSAFE")
        private_file(destination / "installation-secret", installation_secret.read_bytes())
        material["installation-secret"] = "installation-secret"
    for label, configured in (
        ("issuer", settings.bundle_issuer_path),
        ("engines", settings.approved_engine_inventory_path),
    ):
        if configured:
            source = Path(configured)
            if source.is_symlink() or not source.is_file():
                raise ValueError("BACKUP_EXTERNAL_MATERIAL_UNSAFE")
            private_file(destination / (label + ".json"), source.read_bytes())
            material[label] = label + ".json"
    return material


# Only server-generated immutable keys may become paths inside a backup.
_ORIGINAL_TABLES = {
    "veriq_agent_attachments": "agent",
    "veriq_requirement_attachments": "requirement",
    "veriq_defect_attachments": "defect",
}


def _original_s3_objects(connection: BaseDatabaseWrapper) -> Generator[dict[str, Any], None, None]:
    for table, domain in _ORIGINAL_TABLES.items():
        statement = (
            f"SELECT business_id, bucket, object_key, sha256, size_bytes FROM {table} "
            "WHERE storage_backend='S3'"
        )
        with closing(snapshot_rows(connection, statement)) as rows:
            for row in rows:
                parts = row["object_key"].split("/")
                if (
                    len(parts) != 4
                    or parts[0] != "attachments"
                    or parts[2] != domain
                    or str(UUID(parts[1])) != parts[1]
                    or parts[3] != str(UUID(row["business_id"]))
                ):
                    raise ValueError("BACKUP_ORIGINAL_OBJECT_KEY_INVALID")
                yield row


def _archive_s3(
    connection: BaseDatabaseWrapper,
    settings: Settings,
    destination: Path,
    check_cancelled: Callable[[], None],
) -> tuple[list[dict[str, Any]], set[str]]:
    """Verify each live S3 object and retain the deletion fences from the same snapshot."""
    s3_objects = []
    # Recovery is also imported while preparing installations before report storage is configured.
    # pylint: disable-next=import-outside-toplevel
    from srv.reports.services.artifact import key

    client: mypy_boto3_s3.client.S3Client | None = None
    try:
        with closing(live_s3_artifacts(connection)) as rows:
            for row in rows:
                check_cancelled()
                if client is None:
                    client = s3_client(settings)
                object_key = key(
                    row["workspace_id"],
                    row["sha256"],
                    optional_snapshot_value(row, "storage_incarnation"),
                )
                file = "s3-artifacts/" + object_key
                private_file(
                    destination / file,
                    _read_archived_object(
                        client, cast(str, settings.artifact_s3_bucket), object_key, row
                    ),
                )
                s3_objects.append(
                    {
                        "key": object_key,
                        "file": file,
                        "sha256": row["sha256"],
                        "size": row["size_bytes"],
                    }
                )
        with closing(_original_s3_objects(connection)) as originals:
            for row in originals:
                check_cancelled()
                if client is None:
                    client = s3_client(
                        settings.model_copy(update={"artifact_s3_bucket": row["bucket"]})
                    )
                object_key = row["object_key"]
                file = "s3-artifacts/" + object_key
                private_file(
                    destination / file,
                    _read_archived_object(client, row["bucket"], object_key, row),
                )
                s3_objects.append(
                    {
                        "key": object_key,
                        "file": file,
                        "sha256": row["sha256"],
                        "size": row["size_bytes"],
                    }
                )
    finally:
        if client:
            client.close()
    # Artifact deletion records are the authority that prevents late writes from resurrecting objects, so backing up
    # only currently live objects is not enough; restore rebuilds these zero-byte barriers before rewriting live
    # objects, accurately preserving the rejection facts of the old incarnation.
    deletion_query = (
        "SELECT workspace_id, sha256, storage_incarnation, has_storage_incarnation "
        "FROM veriq_artifact_deletions WHERE storage_backend='S3'"
    )
    with closing(snapshot_rows(connection, deletion_query)) as rows:
        tombstones = {
            key(
                row["workspace_id"],
                row["sha256"],
                optional_snapshot_value(row, "storage_incarnation"),
            )
            for row in rows
        }
    return s3_objects, tombstones


def _read_archived_object(
    client: mypy_boto3_s3.client.S3Client, bucket: str, object_key: str, row: dict[str, Any]
) -> bytes:
    """Read the exact size and digest of one S3 object while its backup snapshot remains locked."""
    # The installed report artifact verifier is shared with the maintenance S3 read.
    # pylint: disable-next=import-outside-toplevel
    from srv.reports.services.artifact import MAX_FILE, verify

    with s3_operation("storage.get"):
        response = client.get_object(Bucket=bucket, Key=object_key)
        try:
            raw = response["Body"].read(min(row["size_bytes"], MAX_FILE) + 1)
            verify(raw, row["sha256"], row["size_bytes"])
            return raw
        finally:
            response["Body"].close()


# Maintenance callers supply the independent confirmation flags by their published keyword names.
# pylint: disable-next=too-many-arguments
async def restore(
    db: Database,
    settings: Settings,
    source: Path,
    *,
    expected_digest: str,
    services_stopped: bool,
    allow_restore: bool,
    confirm_empty_target: bool,
    allow_s3_inventory: bool,
    configuration_path: Path,
) -> None:
    """Restore requires an independent manifest digest and three explicit shutdown and empty-target confirmations.

    Rejects any version or key incompatibility; an external artifact write failure keeps the incomplete marker, and a
    partially restored target must never be reported automatically as a usable service.
    """
    alias = orm_alias(db.settings)
    policy = _RestorePolicy(
        expected_digest,
        services_stopped and allow_restore and confirm_empty_target,
        allow_s3_inventory,
        configuration_path,
    )
    await _run_maintenance(
        alias, lambda check_cancelled: _restore(alias, settings, source, policy, check_cancelled)
    )


@dataclass(frozen=True)
class _RestorePolicy:
    """Capture the operator's distinct archive and target confirmations for the maintenance thread."""

    expected_digest: str
    confirmed: bool
    allow_s3_inventory: bool
    configuration_path: Path


def _check_restore_manifest(
    settings: Settings, source: Path, policy: _RestorePolicy, check_cancelled: Callable[[], None]
) -> dict[str, Any]:
    """Verify the archive digest, release identity, all payloads, and archived key fingerprints."""
    manifest_path = safe_snapshot_file(source, "manifest.json")
    if len(policy.expected_digest) != 64 or file_digest(manifest_path) != policy.expected_digest:
        raise ValueError("BACKUP_MANIFEST_DIGEST_MISMATCH")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    site = load_published_site(settings)
    if (
        manifest["format"] != _BACKUP_FORMAT
        or manifest["serverVersion"] != __version__
        or manifest["schemaHeads"] != list(packaged_heads())
        or manifest["buildInfo"] != (site.build_info if site else None)
    ):
        raise ValueError("BACKUP_VERSION_INCOMPATIBLE")
    if (
        manifest["artifactBackend"] != settings.artifact_backend
        or manifest["keyFingerprints"] != key_fingerprints(settings)
        or manifest["signingKeyFingerprint"]
        != sha256(bytes.fromhex(settings.signing_key.get_secret_value())).hexdigest()
    ):
        raise ValueError("BACKUP_CONFIG_KEYS_INCOMPATIBLE")
    for name, identity in manifest["files"].items():
        check_cancelled()
        path = safe_snapshot_file(source, name)
        if path.stat().st_size != identity["size"] or file_digest(path) != identity["sha256"]:
            raise ValueError("BACKUP_PAYLOAD_DIGEST_MISMATCH")
    actual = inventory(source)
    if set(actual) != set(manifest["files"]) | {"manifest.json"}:
        raise ValueError("BACKUP_PAYLOAD_SET_MISMATCH")
    archived_settings = Settings.model_validate(
        json.loads(safe_snapshot_file(source, "configuration.json").read_text(encoding="utf-8"))
    )
    # The confirmed manifest also constrains the signing bytes of the archive and target, preventing the private
    # configuration from disagreeing with the signing identity actually used for restore.
    if (
        key_fingerprints(archived_settings) != manifest["keyFingerprints"]
        or sha256(bytes.fromhex(archived_settings.signing_key.get_secret_value())).hexdigest()
        != manifest["signingKeyFingerprint"]
    ):
        raise ValueError("BACKUP_KEY_MATERIAL_MISMATCH")
    return cast(dict[str, Any], manifest)


def _restore_targets(
    settings: Settings, source: Path, manifest: dict[str, Any], configuration_path: Path
) -> tuple[Path, dict[Path, bytes]]:
    """Resolve empty artifact and trusted material targets before changing persistent state."""
    target = Path(settings.artifact_directory).absolute()
    overlaps_backup = target == source or source in target.parents or target in source.parents
    if overlaps_backup or target.is_symlink():
        raise ValueError("RESTORE_ARTIFACT_TARGET_NOT_EMPTY")
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise ValueError("RESTORE_ARTIFACT_TARGET_NOT_EMPTY")
    for ancestor in target.parents:
        if ancestor.is_symlink():
            raise ValueError("RESTORE_ARTIFACT_TARGET_UNSAFE")
    material_targets = {}
    for label, configured in (
        ("issuer", settings.bundle_issuer_path),
        ("engines", settings.approved_engine_inventory_path),
        ("installation-secret", str(configuration_path.with_suffix(".installation-secret"))),
    ):
        if label in manifest["materials"]:
            if not configured:
                raise ValueError("RESTORE_EXTERNAL_MATERIAL_PATH_REQUIRED")
            path = Path(configured).absolute()
            raw = safe_snapshot_file(source, manifest["materials"][label]).read_bytes()
            if any(parent.is_symlink() for parent in (path, *path.parents)) or (
                path.exists() and (not path.is_file() or path.read_bytes() != raw)
            ):
                raise ValueError("RESTORE_EXTERNAL_MATERIAL_CONFLICT")
            material_targets[path] = raw
    return target, material_targets


def _archived_schema_versions(source: Path, manifest: dict[str, Any]) -> list[dict[str, Any]]:
    """Load the audited versions from the designated, verified table payload."""
    version_entry = manifest["tables"].get(AUDITED_TABLE)
    if not isinstance(version_entry, dict):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    return decode_version_rows(source, version_entry, manifest["schemaHeads"])


def _restore(
    alias: str,
    settings: Settings,
    source: Path,
    policy: _RestorePolicy,
    check_cancelled: Callable[[], None],
) -> None:
    if not policy.confirmed or not source.is_absolute():
        raise ValueError("RESTORE_EXPLICIT_CONFIRMATION_REQUIRED")
    manifest = _check_restore_manifest(settings, source, policy, check_cancelled)
    next_ids = _snapshot_auto_increments(manifest["tables"])
    version_rows = _archived_schema_versions(source, manifest)
    target, material_targets = _restore_targets(
        settings, source, manifest, policy.configuration_path
    )
    check_cancelled()
    client: mypy_boto3_s3.client.S3Client | None = None
    try:
        if manifest["s3Objects"] or manifest["s3Tombstones"] or settings.attachment_backend == "S3":
            if not policy.allow_s3_inventory:
                raise ValueError("RESTORE_S3_LIST_PERMISSION_CONFIRMATION_REQUIRED")
            client = s3_client(settings)
            with s3_operation("storage.list"):
                listing = client.list_objects_v2(
                    Bucket=cast(str, settings.artifact_s3_bucket),
                    MaxKeys=1,
                )
            if listing.get("KeyCount", 0) or listing.get("Contents") or listing.get("IsTruncated"):
                raise ValueError("RESTORE_S3_TARGET_NOT_EMPTY")
        check_cancelled()
        with maintenance_connection(alias, freeze=False) as connection:
            metadata = installed_tables(connection)
            _validate_restore_tables(connection, manifest, metadata)
            _raise_auto_increment_floors(connection, next_ids)
            marker = target / ".veriq-restore-incomplete"
            with transaction.atomic(using=alias):
                check_cancelled()
                restore_version_rows(connection, metadata[AUDITED_TABLE], version_rows)
                target.mkdir(mode=0o700, parents=True, exist_ok=True)
                private_file(marker, b"VeriQ restore is incomplete\n")
                if (source / "file-artifacts").exists():
                    copy_tree(source / "file-artifacts", target, existing_target=True)
                _restore_s3_objects(
                    client, settings.artifact_s3_bucket, source, manifest, check_cancelled
                )
                _load_restore_rows(
                    connection,
                    source,
                    manifest["tables"],
                    metadata,
                    check_cancelled,
                )
                _restore_original_buckets(connection, settings.artifact_s3_bucket)
                _write_restore_materials(material_targets, check_cancelled)
                check_cancelled()
            check_cancelled()
            marker.unlink()
            sync_directory(target)
    finally:
        if client:
            client.close()


def _restore_original_buckets(connection: BaseDatabaseWrapper, target_bucket: str | None) -> None:
    """Point restored originals only at the destination, including uploads pending at backup time."""
    with connection.cursor() as cursor:
        for table in _ORIGINAL_TABLES:
            if target_bucket:
                cursor.execute(
                    f"UPDATE {table} SET bucket=%s, updated_at=updated_at "
                    "WHERE storage_backend IN ('S3','PENDING') AND bucket<>%s",
                    (target_bucket, target_bucket),
                )
            else:
                cursor.execute(
                    f"UPDATE {table} SET bucket='',object_key='',storage_backend='DB',updated_at=updated_at "
                    "WHERE storage_backend='PENDING'"
                )


def _write_restore_materials(
    targets: dict[Path, bytes], check_cancelled: Callable[[], None]
) -> None:
    """Restore missing, previously verified material while preserving identical installed files."""
    for path, raw in targets.items():
        check_cancelled()
        if not path.exists():
            private_file(path, raw)


def _restore_s3_objects(
    client: mypy_boto3_s3.client.S3Client | None,
    bucket: str | None,
    source: Path,
    manifest: dict[str, Any],
    check_cancelled: Callable[[], None],
) -> None:
    """Install deletion fences before writing current S3 objects to the already checked bucket."""
    if client is None:
        return
    for object_key in manifest["s3Tombstones"]:
        check_cancelled()
        with s3_operation("storage.put"):
            client.put_object(Bucket=cast(str, bucket), Key=object_key, Body=b"")
    for item in manifest["s3Objects"]:
        check_cancelled()
        raw = safe_snapshot_file(source, item["file"]).read_bytes()
        with s3_operation("storage.put"):
            client.put_object(Bucket=cast(str, bucket), Key=item["key"], Body=raw)


def _validate_restore_tables(
    connection: BaseDatabaseWrapper,
    manifest: dict[str, Any],
    metadata: dict[str, tuple[str, ...]],
) -> None:
    """Accept only exact matching physical columns, archive files, and an empty restore database.

    Preserve the uninitialized installation placeholder row and current migration-record rules.
    """
    if set(manifest["tables"]) != set(metadata):
        raise ValueError("BACKUP_TABLE_SET_MISMATCH")
    quote = connection.ops.quote_name
    with connection.cursor() as cursor:
        cursor.execute("SELECT @@SESSION.foreign_key_checks")
        if cursor.fetchone() != (1,):
            raise ValueError("RESTORE_FOREIGN_KEY_CHECKS_DISABLED")
        for name, columns in metadata.items():
            entry = manifest["tables"][name]
            if entry.get("columns") != list(columns):
                raise ValueError("BACKUP_COLUMNS_INCOMPATIBLE")
            filename = f"tables/{name}.jsonl"
            if entry.get("file") != filename or filename not in manifest["files"]:
                raise ValueError("BACKUP_TABLE_FILE_INVALID")
            count = entry.get("rows")
            if (not isinstance(count, int) or isinstance(count, bool)) or count < 0:
                raise ValueError("BACKUP_ROW_COUNT_MISMATCH")
            if name == AUDITED_TABLE:
                continue
            if name == "veriq_installation":
                cursor.execute(
                    "SELECT singleton_key, initialized, setup_secret_hash FROM veriq_installation LIMIT 2"
                )
                rows = cursor.fetchall()
                if rows and (len(rows) != 1 or rows[0][0] != 1 or rows[0][1] or rows[0][2]):
                    raise ValueError("RESTORE_DATABASE_NOT_EMPTY")
            else:
                cursor.execute(f"SELECT 1 FROM {quote(name)} LIMIT 1")
                if cursor.fetchone() is not None:
                    raise ValueError("RESTORE_DATABASE_NOT_EMPTY")


def _load_restore_rows(
    connection: BaseDatabaseWrapper,
    source: Path,
    entries: dict[str, Any],
    metadata: dict[str, tuple[str, ...]],
    check_cancelled: Callable[[], None],
) -> None:
    """Within the caller's single transaction, write ordinary facts by frozen columns.

    Relations are rebuilt by triggers, and all data and relations are verified before foreign keys are re-enabled.
    """
    witnesses = witness_tables()
    with connection.cursor() as cursor:
        cursor.execute("SET SESSION foreign_key_checks=0")
        try:
            cursor.execute("DELETE FROM veriq_installation")
            for name, columns in metadata.items():
                check_cancelled()
                if name == AUDITED_TABLE or name in witnesses:
                    continue
                entry = entries[name]
                count = 0
                sql = snapshot_insert(connection, name, columns)
                with safe_snapshot_file(source, entry["file"]).open(encoding="utf-8") as stream:
                    for line in stream:
                        check_cancelled()
                        row = json.loads(line)
                        if not isinstance(row, dict) or row.keys() != set(columns):
                            raise ValueError("BACKUP_ROW_COLUMNS_INVALID")
                        cursor.execute(sql, [decode_value(row[key]) for key in columns])
                        count += 1
                if count != entry["rows"]:
                    raise ValueError("BACKUP_ROW_COUNT_MISMATCH")
            # Source INSERTs have already generated derived facts on the same connection; verify references from the
            # backup and restore the derived rows' audit fields only.
            for name in sorted(witnesses):
                check_cancelled()
                entry = entries[name]
                with safe_snapshot_file(source, entry["file"]).open(encoding="utf-8") as stream:
                    restore_witness_rows(
                        connection,
                        name,
                        metadata[name],
                        (
                            {key: decode_value(value) for key, value in json.loads(line).items()}
                            for line in stream
                        ),
                        expected_rows=entry["rows"],
                    )
            _require_valid_snapshot_references(connection, witnesses)
        finally:
            try:
                cursor.execute("SET SESSION foreign_key_checks=1")
            except BaseException:
                connection.close()
                raise
