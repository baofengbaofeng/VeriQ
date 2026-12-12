"""Readiness checks probe the database, static inventory, and storage per request, reusing short-lived results.

Each dependency has an independent probe deadline, and the process liveness entry can still respond independently.
"""

import asyncio
from dataclasses import dataclass, field
import os
from pathlib import Path
import secrets
from hashlib import sha256
from time import monotonic
from collections.abc import Callable
from typing import Any

from botocore.exceptions import BotoCoreError, ClientError
from django.db import DatabaseError, connections

from srv.core.logging_context import new_trace, use_trace
from srv.persistence import schema_integrity
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.core.file_volume import check_volume
from srv.core.outbound import s3_operation
from srv.core.problem import Problem
from srv.config.published_site import PublishedSite, load_published_site
from srv.config.settings import Settings
from srv.execution.services.local_compiler import compiler_checks

_DATABASE_SECONDS = 1
_SCHEMA_WAIT_SECONDS = 2.75
_STRUCTURE_SCAN_SECONDS = 10
_RESPONSE_SECONDS = 3


def packaged_heads() -> tuple[str, ...]:
    """Check the actual version against the service's own Django migration inventory, so readiness, backup.

    Restore use the same installation end state.
    """
    return schema_integrity.packaged_heads()


def file_probe(root: str) -> bool:
    """Access the existing storage root through directory descriptors that never follow links level by level.

    Write only an exclusive random probe and remove it completely; it neither creates the root automatically nor reads
    customer evidence, thereby checking real read/write and sync capability.
    """
    directory = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    name = ".veriq-readiness-" + secrets.token_hex(16)
    created = False
    try:
        for component in Path(os.path.abspath(root)).parts[1:]:
            next_directory = os.open(
                component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory
            )
            os.close(directory)
            directory = next_directory
        try:
            os.stat(".veriq-restore-incomplete", dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            return False
        descriptor = os.open(
            name,
            os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=directory,
        )
        created = True
        with os.fdopen(descriptor, "w+b") as stream:
            payload = b"VeriQ storage readiness\n"
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
            stream.seek(0)
            valid = stream.read(len(payload) + 1) == payload
        os.unlink(name, dir_fd=directory)
        created = False
        os.fsync(directory)
        return valid
    finally:
        try:
            if created:
                os.unlink(name, dir_fd=directory)
                os.fsync(directory)
        finally:
            os.close(directory)


@dataclass
class _ProbeTasks:
    """Track ongoing probes so a timed-out response never starts another copy of the same work."""

    flight: asyncio.Task[dict[str, bool]] | None = None
    database: asyncio.Task[dict[str, bool]] | None = None
    version: asyncio.Task[str | None] | None = None
    schema: asyncio.Task[bool] | None = None
    blocking: dict[str, asyncio.Task[bool]] = field(default_factory=dict)


@dataclass(frozen=True)
class _SchemaReading:
    """Record the freshness, verification and associated file volume from a single schema scan."""

    completed: float
    verified: bool
    volume_id: str | None


class ReadinessMonitor:
    """Each application owns an on-demand monitor that coalesces simultaneous readiness requests.

    Keeps results for one second; after blocking work times out, the same probe is not queued again, preventing a failed
    dependency from causing unbounded thread accumulation or stale success resurrection.
    """

    def __init__(self, settings: Settings, db: Database, site: PublishedSite | None) -> None:
        """Save the frontend identity and database handle already validated at startup.

        Later disk checks must match this baseline and cannot silently accept a new inventory created at runtime as the
        same published installation.
        """
        self.settings, self.db, self.site = settings, db, site
        self._tasks = _ProbeTasks()
        self._schema: _SchemaReading | None = None
        self._cache: tuple[float, dict[str, bool]] | None = None
        self._closed = False

    async def check(self) -> dict[str, bool]:
        """Request a shared single check that shields cancellation.

        Only results completed within one second may be reused; one client disconnect does not cancel the check used by
        other clients, and calls after close always return all dependencies unavailable.
        """
        if self._closed:
            return dict.fromkeys(("database", "mysqlVersion", "schema", "static", "storage"), False)
        if self._cache is not None and monotonic() - self._cache[0] < 1:
            return {**self._cache[1], **compiler_checks(self.db)}
        if self._tasks.flight is None or self._tasks.flight.done():
            with use_trace(new_trace()):
                self._tasks.flight = asyncio.create_task(self._check())
        return {**await asyncio.shield(self._tasks.flight), **compiler_checks(self.db)}

    async def _database(self) -> dict[str, bool]:
        result = {"database": False, "mysqlVersion": False, "schema": False}
        if self._tasks.version is not None and not self._tasks.version.done():
            return result
        started = asyncio.get_running_loop().time()
        try:
            alias = orm_alias(self.settings, probe_timeout=_DATABASE_SECONDS)

            def version_query() -> str:
                """Read only the actual server version to prove the connection works.

                Migration or structure failures are reported later in an independent phase.
                """
                with connections[alias].cursor() as cursor:
                    cursor.execute("SELECT VERSION()")
                    return str(cursor.fetchone()[0])

            async def read_version() -> str | None:
                """Keep this connection result for the current probe to read.

                Settle driver failures that exceeded the HTTP deadline.
                """
                try:
                    return await run_orm_connection(alias, version_query)
                except (DatabaseError, OSError):
                    return None

            self._tasks.version = asyncio.create_task(read_version())
            async with asyncio.timeout_at(started + _DATABASE_SECONDS) as deadline:
                version = await asyncio.shield(self._tasks.version)
                if version is None:
                    return result
                result["database"] = True
                result["mysqlVersion"] = (
                    version.startswith("8.4.") and "mariadb" not in version.lower()
                )
                deadline.reschedule(started + _SCHEMA_WAIT_SECONDS)
                result["schema"] = await self._structure()
        except (DatabaseError, TimeoutError, OSError, ValueError):
            pass
        return result

    async def _structure(self) -> bool:
        """Reuse the just-completed verification or the same in-flight task.

        The current HTTP deadline does not cancel the full structure scan.
        """
        if self._schema is not None:
            completed, verified = self._schema.completed, self._schema.verified
            if monotonic() - completed < 1:
                return verified
        if self._tasks.schema is None or self._tasks.schema.done():
            self._tasks.schema = asyncio.create_task(self._scan_structure())
        return await asyncio.shield(self._tasks.schema)

    async def _scan_structure(self) -> bool:
        started = monotonic()
        try:
            alias = orm_alias(self.settings, probe_timeout=_STRUCTURE_SCAN_SECONDS)

            def scan() -> tuple[bool, str | None]:
                """Within one physical connection, check the migration heads, installation singleton.

                Actual structure, and return the file volume identity observed by this verification.
                """
                connection = connections[alias]
                if schema_integrity.installed_heads(connection) != packaged_heads():
                    return False, None
                with connection.cursor() as cursor:
                    cursor.execute(
                        "SELECT CASE WHEN EXISTS (SELECT 1 FROM veriq_artifacts "
                        "WHERE storage_backend='FILE' AND NOT has_expired_at) "
                        "OR EXISTS (SELECT 1 FROM veriq_artifact_deletions "
                        "WHERE storage_backend='FILE' AND NOT has_deleted_at) "
                        "THEN IF(has_file_volume_id, file_volume_id, '') ELSE NULL END "
                        "FROM veriq_installation WHERE singleton_key=1"
                    )
                    installed = cursor.fetchone()
                if installed is None:
                    return False, None
                issues = schema_integrity.inspect_schema_integrity(
                    connection, monitoring_routine=self.settings.readiness_trigger_routine
                )
                return not issues, installed[0]

            verified, volume_id = await run_orm_connection(alias, scan)
        except (DatabaseError, OSError, ValueError):
            verified, volume_id = False, None
        completed = monotonic()
        verified = verified and completed - started <= _STRUCTURE_SCAN_SECONDS
        self._schema = _SchemaReading(completed, verified, volume_id if verified else None)
        return verified

    def _static(self) -> bool:
        if self.settings.environment == "development":
            return True
        current = load_published_site(self.settings)
        return (
            current is not None
            and self.site is not None
            and (
                current.build_info == self.site.build_info
                and current.public_files == self.site.public_files
            )
        )

    def _storage(self) -> bool:
        if (Path(self.settings.artifact_directory) / ".veriq-restore-incomplete").exists():
            return False
        if self.settings.attachment_backend == "INLINE":
            return True
        config = self.settings
        if not config.artifact_s3_bucket or config.readiness_s3_strategy == "disabled":
            return False
        # boto3 imports a socket probe. Offline CLI and FILE deployments must not load it at startup.
        # pylint: disable-next=import-outside-toplevel
        import boto3

        # pylint: disable-next=import-outside-toplevel
        from botocore.config import Config as S3Config

        client = boto3.client(
            "s3",
            endpoint_url=config.artifact_s3_endpoint,
            region_name=config.artifact_s3_region,
            config=S3Config(
                connect_timeout=0.5, read_timeout=0.5, retries={"total_max_attempts": 1}
            ),
        )
        try:
            if config.readiness_s3_strategy == "head-bucket":
                with s3_operation("storage.head_bucket"):
                    client.head_bucket(Bucket=config.artifact_s3_bucket)
                return True
            # The read-object strategy validation requires an object key; if validation is bypassed and the key is None,
            # skip the object request and close the client via the cleanup below.
            object_key = config.readiness_s3_object_key
            if object_key is None:
                return False
            with s3_operation("storage.get"):
                response = client.get_object(Bucket=config.artifact_s3_bucket, Key=object_key)
                body = response["Body"]
                try:
                    payload = body.read(config.readiness_s3_object_size + 1)
                    return (
                        len(payload) == config.readiness_s3_object_size
                        and sha256(payload).hexdigest() == config.readiness_s3_object_sha256
                    )
                finally:
                    body.close()
        finally:
            client.close()

    async def _blocking(self, name: str, function: Callable[[], bool]) -> bool:
        previous = self._tasks.blocking.get(name)
        if previous is not None:
            if not previous.done():
                return False
            previous.result()

        async def work() -> bool:
            try:
                return bool(await asyncio.to_thread(function))
            except (OSError, ValueError, BotoCoreError, ClientError):
                return False

        worker = asyncio.create_task(work())
        self._tasks.blocking[name] = worker
        try:
            async with asyncio.timeout(2):
                return await asyncio.shield(worker)
        except TimeoutError:
            return False

    async def _check(self) -> dict[str, bool]:
        defaults = {"database": False, "mysqlVersion": False, "schema": False}
        deadline = asyncio.get_running_loop().time() + _RESPONSE_SECONDS
        if self._tasks.database is None or self._tasks.database.done():
            if self._tasks.database is not None:
                self._tasks.database.result()
            self._tasks.database = asyncio.create_task(self._database())
            database_task = self._tasks.database
        else:
            database_task = None
        static_task = asyncio.create_task(self._blocking("static", self._static))
        storage_task = asyncio.create_task(self._blocking("storage", self._storage))
        tasks: set[asyncio.Task[Any]] = {static_task, storage_task}
        if database_task:
            tasks.add(database_task)
        done, pending = await asyncio.wait(tasks, timeout=_RESPONSE_SECONDS)
        database = database_task.result() if database_task in done else defaults
        static = static_task.result() if static_task in done else False
        storage = storage_task.result() if storage_task in done else False
        if self.settings.attachment_backend == "INLINE":
            storage = storage and database["database"]
        if storage:
            storage = await self._check_file_volume(deadline)
        for task in pending:
            if task is not database_task:
                task.cancel()
        result = {**database, "static": static, "storage": storage}
        # When the structure result is reused, the outer cache must not extend the validity of that evidence.
        completed = (
            self._schema.completed
            if database["schema"] and self._schema is not None
            else monotonic()
        )
        self._cache = (completed, result)
        return result

    async def _check_file_volume(self, deadline: float) -> bool:
        """Use only the response budget remaining after the ordinary storage probe."""
        volume_id = self._schema.volume_id if self._schema else None
        if volume_id is None:
            return True

        def verify_mount() -> bool:
            try:
                check_volume(Path(self.settings.artifact_directory), volume_id)
            except Problem:
                return False
            return file_probe(self.settings.artifact_directory)

        try:
            async with asyncio.timeout_at(deadline):
                return await self._blocking("file-volume", verify_mount)
        except TimeoutError:
            return False

    async def close(self) -> None:
        """Stop accepting new readiness checks and wait for checks.

        Blocking work already owned by this application to release descriptors; filesystem or credential discovery in
        threads cannot be forcibly terminated, so shutdown does not promise hard termination of kernel calls.
        """
        self._closed = True
        if self._tasks.flight:
            await asyncio.gather(self._tasks.flight, return_exceptions=True)
        if self._tasks.database:
            await asyncio.gather(self._tasks.database, return_exceptions=True)
        if self._tasks.version:
            await asyncio.gather(self._tasks.version, return_exceptions=True)
        if self._tasks.schema:
            await asyncio.gather(self._tasks.schema, return_exceptions=True)
        await asyncio.gather(*self._tasks.blocking.values(), return_exceptions=True)
