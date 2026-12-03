"""
VeriQ 停机备份以 MySQL 全局读锁固定所有表的同一状态，同时保存真实制品和生效密钥配置；恢复仅面向已经显式迁移的空目标，
版本、摘要、密钥和业务引用全部匹配才可解除失败标记。
"""

from __future__ import annotations

import asyncio
import json
import os
from collections import defaultdict
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from hashlib import sha256
from pathlib import Path
from threading import Event
from typing import TYPE_CHECKING, Any, cast

from django.db import DatabaseError, connections, transaction
from django.db.backends.base.base import BaseDatabaseWrapper

from srv import __version__
from srv.config.published_site import load_published_site
from srv.config.settings import Settings, operator_config_values
from srv.core.file_volume import check_volume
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
    """取消时通知原维护线程退出，在其回滚并释放原物理锁以后再传播取消，防止后台执行已中断的恢复提交。"""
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
        except Exception:
            pass
        raise


@contextmanager
def maintenance_connection(alias: str, *, freeze: bool) -> Iterator[BaseDatabaseWrapper]:
    """
    备份与恢复在原物理 Django 会话持有同一迁移命名锁，备份额外冻结真实数据库。释放期间核对连接身份，
    清理状态无法确认时拒绝成功，驱动错误不得触发切换会话再声明原锁已释放。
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
    """
    验证目标 MySQL 版本、Django 迁移记录以及现行物理定义，再读取每张备份表的精确列顺序。
    框架应用记录只在目标校验，不从恢复源改写；带原审计的 VeriQ 版本行仍随其他应用表备份。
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
    """验证备份和目标表的下一个自增值是正的有符号 BIGINT，拒绝布尔值和不能写回目标的数值。"""
    if type(value) is not int or not 1 <= value < 2**63:
        raise ValueError(error)
    return value


def _current_auto_increments(connection: BaseDatabaseWrapper, tables: set[str]) -> dict[str, int]:
    """读取同一数据库会话的真实自增边界，关闭当前连接的表统计缓存后在读取结束时还原其配置。"""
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
    """在连接目标之前验证各归档表的自增边界，只有通过验证的范围才用于单独的 MySQL DDL 步骤。"""
    if not isinstance(entries, dict) or any(
        not isinstance(entry, dict) for entry in entries.values()
    ):
        raise ValueError("BACKUP_AUTO_INCREMENT_INVALID")
    return {
        name: _next_id(entry.get("nextId"), "BACKUP_AUTO_INCREMENT_INVALID")
        for name, entry in entries.items()
    }


def _raise_auto_increment_floors(connection: BaseDatabaseWrapper, archived: dict[str, int]) -> None:
    """
    持维护锁提高空库的自增计数，保留已有更高值。ALTER 会隐式提交，所以在恢复业务行前执行，避免影响数据事务的原子性。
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
    """逐条核对已验证的组合外键，确保全部外键恢复有效且被其他记录引用的派生行号从未被重新分配。"""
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
    """
    停机声明之外再检查数据库中的在途任务、隔离容量、未完成发布和导出；这些状态可能仍有外部进程写入，因此无法仅靠暂停
    HTTP 服务证明制品已经稳定，遇到任何一个就拒绝备份。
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
    """
    只为兼容比较计算生效密钥的摘要，完整配置仅写入私有备份载荷而不输出到日志；密钥标识与字节共同参与比较，
    防止同名密钥被错误替换后恢复出不可解密的数据库。
    """
    values = {**settings.previous_master_keys, settings.master_key_id: settings.master_key}
    return {
        key: sha256(bytes.fromhex(value.get_secret_value())).hexdigest()
        for key, value in values.items()
    }


def s3_client(settings: Settings) -> "mypy_boto3_s3.client.S3Client":
    """
    仅在备份中确实存在 S3 记录或恢复明确允许桶清单检查时创建真实客户端，操作使用既有 boto3 依赖与有界网络超时，
    不改变业务存储适配器或探测策略的权限默认值。

    工厂返回前已检查同一个配置对象的桶名，后续请求的类型转换只表达该检查建立的字符串约束。
    """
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
    """
    操作员确认所有写入服务停止后，在同一全局读锁窗口流式导出全部真实表与外置字节并保存生效配置、签发私钥和引擎库存，
    只有所有载荷同步完成才写入完成清单并返回摘要。
    """
    alias = orm_alias(db.settings)
    return await _run_maintenance(
        alias,
        lambda check_cancelled: _backup(
            alias,
            settings,
            destination,
            services_stopped,
            configuration_path,
            check_cancelled,
        ),
    )


def _backup(
    alias: str,
    settings: Settings,
    destination: Path,
    services_stopped: bool,
    configuration_path: Path,
    check_cancelled: Callable[[], None],
) -> str:
    if not services_stopped or not destination.is_absolute() or destination.exists():
        raise ValueError("BACKUP_REQUIRES_QUIESCENT_NEW_ABSOLUTE_DIRECTORY")
    artifact_root = Path(settings.artifact_directory).absolute()
    if artifact_root == destination or artifact_root in destination.parents:
        raise ValueError("BACKUP_DESTINATION_INSIDE_ARTIFACT_ROOT")
    check_cancelled()
    with maintenance_connection(alias, freeze=True) as connection:
        metadata = installed_tables(connection)
        require_quiescent(connection)
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT file_volume_id, has_file_volume_id FROM veriq_installation WHERE singleton_key=1"
            )
            row = cursor.fetchone()
        volume = row[0] if row and row[1] else None
        if volume:
            check_volume(artifact_root, volume)
        next_ids = _current_auto_increments(connection, set(metadata))
        witnesses = witness_tables()
        quote = connection.ops.quote_name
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
                statement = f"SELECT * FROM {quote(name)}"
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
        table_directory = os.open(destination / "tables", os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(table_directory)
        finally:
            os.close(table_directory)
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
        if artifact_root.exists():
            if (artifact_root / ".veriq-restore-incomplete").exists():
                raise ValueError("RESTORE_INCOMPLETE")
            copy_tree(artifact_root, destination / "file-artifacts")
        elif settings.artifact_backend == "FILE":
            raise ValueError("ARTIFACT_ROOT_MISSING")
        s3_objects = []
        from srv.reports.services.artifact import MAX_FILE, key, verify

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
                    with s3_operation("storage.get"):
                        response = client.get_object(
                            Bucket=cast(str, settings.artifact_s3_bucket),
                            Key=object_key,
                        )
                        try:
                            raw = response["Body"].read(min(row["size_bytes"], MAX_FILE) + 1)
                            verify(raw, row["sha256"], row["size_bytes"])
                        finally:
                            response["Body"].close()
                    file = "s3-artifacts/" + object_key
                    private_file(destination / file, raw)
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
        # 制品删除记录是防止迟到写入复活的权威，不能只备份当前存活对象；恢复在重新写入存活对象之前先重建这些零字节屏障，
        # 精确保留旧 incarnation 的拒绝事实。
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
        directory = os.open(destination, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    return file_digest(destination / "manifest.json")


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
    """
    恢复必须携带独立清单摘要和三项显式停机及空目标确认，拒绝任何版本或密钥不兼容；外部制品写入失败时保留不完整标记，
    禁止将部分恢复的目标自动报告为可用服务。
    """
    alias = orm_alias(db.settings)
    await _run_maintenance(
        alias,
        lambda check_cancelled: _restore(
            alias,
            settings,
            source,
            expected_digest=expected_digest,
            services_stopped=services_stopped,
            allow_restore=allow_restore,
            confirm_empty_target=confirm_empty_target,
            allow_s3_inventory=allow_s3_inventory,
            configuration_path=configuration_path,
            check_cancelled=check_cancelled,
        ),
    )


def _restore(
    alias: str,
    settings: Settings,
    source: Path,
    *,
    expected_digest: str,
    services_stopped: bool,
    allow_restore: bool,
    confirm_empty_target: bool,
    allow_s3_inventory: bool,
    configuration_path: Path,
    check_cancelled: Callable[[], None],
) -> None:
    if (
        not services_stopped
        or not allow_restore
        or not confirm_empty_target
        or not source.is_absolute()
    ):
        raise ValueError("RESTORE_EXPLICIT_CONFIRMATION_REQUIRED")
    manifest_path = safe_snapshot_file(source, "manifest.json")
    if len(expected_digest) != 64 or file_digest(manifest_path) != expected_digest:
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
    # 已确认的清单同时约束归档和目标的签名字节，避免私有配置与实际恢复使用的签名身份不一致。
    if (
        key_fingerprints(archived_settings) != manifest["keyFingerprints"]
        or sha256(bytes.fromhex(archived_settings.signing_key.get_secret_value())).hexdigest()
        != manifest["signingKeyFingerprint"]
    ):
        raise ValueError("BACKUP_KEY_MATERIAL_MISMATCH")
    next_ids = _snapshot_auto_increments(manifest["tables"])
    version_entry = manifest["tables"].get(AUDITED_TABLE)
    if not isinstance(version_entry, dict):
        raise ValueError("BACKUP_SCHEMA_PAYLOAD_MISMATCH")
    version_rows = decode_version_rows(source, version_entry, manifest["schemaHeads"])
    target = Path(settings.artifact_directory).absolute()
    if (
        target == source
        or source in target.parents
        or target in source.parents
        or target.is_symlink()
        or (target.exists() and (not target.is_dir() or any(target.iterdir())))
    ):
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
    check_cancelled()
    client: mypy_boto3_s3.client.S3Client | None = None
    try:
        if manifest["s3Objects"] or manifest["s3Tombstones"] or settings.artifact_backend == "S3":
            if not allow_s3_inventory:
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
                if client:
                    bucket = cast(str, settings.artifact_s3_bucket)
                    for object_key in manifest["s3Tombstones"]:
                        check_cancelled()
                        with s3_operation("storage.put"):
                            client.put_object(Bucket=bucket, Key=object_key, Body=b"")
                    for item in manifest["s3Objects"]:
                        check_cancelled()
                        raw = safe_snapshot_file(source, item["file"]).read_bytes()
                        with s3_operation("storage.put"):
                            client.put_object(Bucket=bucket, Key=item["key"], Body=raw)
                _load_restore_rows(
                    connection,
                    source,
                    manifest["tables"],
                    metadata,
                    check_cancelled,
                )
                for path, raw in material_targets.items():
                    check_cancelled()
                    if not path.exists():
                        private_file(path, raw)
                check_cancelled()
            check_cancelled()
            marker.unlink()
            directory = os.open(target, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if client:
            client.close()


def _validate_restore_tables(
    connection: BaseDatabaseWrapper,
    manifest: dict[str, Any],
    metadata: dict[str, tuple[str, ...]],
) -> None:
    """只接受确切匹配的物理列、归档文件和空恢复数据库，保留未初始化的安装占位行及现行迁移记录规则。"""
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
            if type(count) is not int or count < 0:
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
    """在调用者单一事务按冻结列写入普通事实，关系由触发器重建，重新启用外键前校验全部数据及关系。"""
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
                sql = snapshot_insert(connection, name, columns)
                count = 0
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
            # 源 INSERT 已在同一连接生成派生事实，从备份只核验引用并还原派生行的审计字段。
            for name in sorted(witnesses):
                check_cancelled()
                entry = entries[name]
                with safe_snapshot_file(source, entry["file"]).open(encoding="utf-8") as stream:
                    rows = (
                        {key: decode_value(value) for key, value in json.loads(line).items()}
                        for line in stream
                    )
                    restore_witness_rows(
                        connection, name, metadata[name], rows, expected_rows=entry["rows"]
                    )
            _require_valid_snapshot_references(connection, witnesses)
        finally:
            try:
                cursor.execute("SET SESSION foreign_key_checks=1")
            except BaseException:
                connection.close()
                raise
