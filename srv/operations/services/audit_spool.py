"""Audit metadata during local persistence failures, isolated by target database and installation key for replay."""

from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime
from hmac import compare_digest, digest
from logging import ERROR
import json
import os
from pathlib import Path
import sqlite3
import stat
from uuid import UUID

from srv.core.log import log
from srv.config.settings import Settings
from srv.persistence.mysql_url import parse_mysql_url

_BATCH_SIZE = 64
_PURPOSE = b"veriq-operation-audit-v1\0"


@dataclass(frozen=True, slots=True)
class AuditRecord:
    """Hold the normalized event fields written to the operation audit queue."""

    request_id: str
    actor_id: str | None
    workspace_id: str | None
    action: str
    principal: str
    occurred_at: datetime

    def metadata(self) -> tuple[str, str | None, str | None, str, str]:
        """Fixed write fields are used for deduplication; repeated delivery does not replace the first saved time."""
        return (self.request_id, self.actor_id, self.workspace_id, self.action, self.principal)


class AuditReplayConflict(ValueError):
    """The same event ID already maps to different content; keep the existing data and leave the conflict for review."""


@dataclass(frozen=True, slots=True)
class PendingAudit:
    """Identify one signed spool record and its queue file for replay and settlement."""

    path: Path
    key: bytes
    request_id: str
    body: bytes
    signature: bytes

    def record(self) -> AuditRecord:
        """Verify the record signature before returning the operation audit payload."""
        if not compare_digest(digest(self.key, self.body, "sha256"), self.signature):
            raise ValueError("Invalid audit spool signature")
        verified_id, actor, workspace, action, principal, instant = json.loads(self.body)
        if verified_id != self.request_id:
            raise ValueError("Invalid audit spool identifier")
        return AuditRecord(
            verified_id, actor, workspace, action, principal, datetime.fromisoformat(instant)
        )


def _private(path: Path, *, directory: bool) -> None:
    metadata = path.lstat()
    correct_type = stat.S_ISDIR(metadata.st_mode) if directory else stat.S_ISREG(metadata.st_mode)
    owned = os.name != "posix" or metadata.st_uid == os.getuid()
    private_mode = not metadata.st_mode & 0o077
    valid_links = directory or metadata.st_nlink == 1
    if not (correct_type and private_mode and owned and valid_links):
        raise OSError("Audit spool must be private and locally owned")


class OperationAuditSpool:
    """Atomically commit events, delivery receipts, and rejection state with SQLite.

    Still readable after process restart.
    """

    def __init__(self, settings: Settings) -> None:
        target = parse_mysql_url(settings.database_url.get_secret_value())
        scope = json.dumps(
            [
                (target.host or "localhost").lower(),
                target.port or 3306,
                target.database or "",
                target.query.get("unix_socket"),
            ]
        ).encode()
        self.directory = (
            Path(settings.audit_spool_directory)
            if settings.audit_spool_directory is not None
            else Path(settings.artifact_directory).parent / "audit-spool"
        ).absolute()
        self._stores: dict[Path, bytes] = {}
        for secret in (settings.master_key, *settings.previous_master_keys.values()):
            key = digest(bytes.fromhex(secret.get_secret_value()), _PURPOSE + scope, "sha256")
            name = digest(key, b"local-storage-name", "sha256").hex() + ".sqlite3"
            self._stores[self.directory / name] = key
        self._primary = next(iter(self._stores))

    @contextmanager
    def _open(self, path: Path, *, create: bool = False) -> Iterator[sqlite3.Connection]:
        if create:
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        _private(self.directory, directory=True)
        if create:
            try:
                os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
            except FileExistsError:
                pass
        _private(path, directory=False)
        # mode=rw prevents recreating a permissive empty file in the race where the path is cleaned up.
        with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=1)) as store:
            store.execute("PRAGMA synchronous = FULL")
            with store:
                if create:
                    store.execute(
                        "CREATE TABLE IF NOT EXISTS pending ("
                        "request_id TEXT PRIMARY KEY, body BLOB NOT NULL, signature BLOB NOT NULL, "
                        "rejected INTEGER NOT NULL DEFAULT 0 CHECK (rejected IN (0, 1)))"
                    )
                yield store

    def append(self, record: AuditRecord) -> None:
        """Persist an operation audit record in the private retry queue."""
        if str(UUID(record.request_id)) != record.request_id:
            raise ValueError("Invalid audit request identifier")
        body = json.dumps((*record.metadata(), record.occurred_at.isoformat())).encode()
        key = self._stores[self._primary]
        signature = digest(key, body, "sha256")
        with self._open(self._primary, create=True) as store:
            inserted = store.execute(
                "INSERT INTO pending (request_id, body, signature) VALUES (?, ?, ?) "
                "ON CONFLICT (request_id) DO NOTHING",
                (record.request_id, body, signature),
            )
            if inserted.rowcount == 0:
                original = store.execute(
                    "SELECT request_id, body, signature FROM pending WHERE request_id = ?",
                    (record.request_id,),
                ).fetchone()
                if (
                    PendingAudit(self._primary, key, *original).record().metadata()
                    != record.metadata()
                ):
                    raise AuditReplayConflict("Conflicting local audit event")

    def pending(self) -> list[PendingAudit]:
        """Read healthy queues by key and write order; a single file failure is left for later inspection."""
        records: list[PendingAudit] = []
        for path, key in self._stores.items():
            try:
                with self._open(path) as store:
                    rows = store.execute(
                        "SELECT request_id, body, signature FROM pending "
                        "WHERE rejected = 0 ORDER BY rowid LIMIT ?",
                        (_BATCH_SIZE,),
                    ).fetchall()
            except FileNotFoundError:
                continue
            except (OSError, sqlite3.Error) as error:
                log(
                    "_undef",
                    "audit.spool_unavailable",
                    level=ERROR,
                    phase="scan",
                    error_type=type(error).__name__,
                )
                continue
            records.extend(PendingAudit(path, key, *row) for row in rows)
        return records

    def settle(self, pending: PendingAudit, *, reject: bool = False) -> None:
        """Confirm only the same event read in this batch.

        Preventing a concurrent process from clearing another record.
        """
        try:
            with self._open(pending.path) as store:
                command = "UPDATE pending SET rejected = 1" if reject else "DELETE FROM pending"
                store.execute(
                    command + " WHERE request_id = ? AND body = ? AND signature = ?",
                    (pending.request_id, pending.body, pending.signature),
                )
        except FileNotFoundError:
            pass
