"""就绪检查按请求探测数据库、静态库存和存储，并复用短期结果。

各依赖有独立探测时限，进程存活入口仍可独立响应。
"""

import asyncio
import os
from pathlib import Path
import secrets
from hashlib import sha256
from time import monotonic
from collections.abc import Callable
from typing import Any

from django.db import DatabaseError, connections

from srv.core.logging_context import new_trace, use_trace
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
    """从服务自身的 Django 迁移库存核对实际版本，使就绪、备份和恢复使用同一个安装终态。"""
    from srv.persistence.schema_integrity import packaged_heads as installed_release_heads

    return installed_release_heads()


def file_probe(root: str) -> bool:
    """通过逐级不跟随链接的目录描述符访问已有存储根，只写入独占随机探针并完整清除，既不自动创建根目录也不读取客户证据，
    从而检查真实读写及同步能力。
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


class ReadinessMonitor:
    """每个应用独占一个按需监视器，合并同时到达的就绪请求并保留一秒结果；阻塞工作超时后不再排队相同探针，
    防止故障依赖造成无限线程积累或过期成功复活。
    """

    def __init__(self, settings: Settings, db: Database, site: PublishedSite | None) -> None:
        """保存启动时已经校验的前端身份以及数据库句柄，后续磁盘检查必须匹配这个基线，不能把运行中的新库存自动当作同一已
        发布安装而静默接受。
        """
        self.settings, self.db, self.site = settings, db, site
        self._flight: asyncio.Task[dict[str, bool]] | None = None
        self._workers: dict[str, asyncio.Task[bool]] = {}
        self._database_worker: asyncio.Task[dict[str, bool]] | None = None
        self._version_worker: asyncio.Task[str | None] | None = None
        self._schema_worker: asyncio.Task[bool] | None = None
        self._schema_result: tuple[float, bool] | None = None
        self._result: dict[str, bool] | None = None
        self._completed = 0.0
        self._closed = False
        self._file_volume_id: str | None = None

    async def check(self) -> dict[str, bool]:
        """请求共享屏蔽取消的单次检查，只有完成时间一秒以内的结果可回用；单个客户端断开不会取消其他客户端使用的检查，
        关闭后的调用始终返回全部依赖不可用。
        """
        if self._closed:
            return dict.fromkeys(("database", "mysqlVersion", "schema", "static", "storage"), False)
        if self._result is not None and monotonic() - self._completed < 1:
            return {**self._result, **compiler_checks(self.db)}
        if self._flight is None or self._flight.done():
            with use_trace(new_trace()):
                self._flight = asyncio.create_task(self._check())
        return {**await asyncio.shield(self._flight), **compiler_checks(self.db)}

    async def _database(self) -> dict[str, bool]:
        result = {"database": False, "mysqlVersion": False, "schema": False}
        if self._version_worker is not None and not self._version_worker.done():
            return result
        started = asyncio.get_running_loop().time()
        try:
            alias = orm_alias(self.settings, probe_timeout=_DATABASE_SECONDS)

            def version_query() -> str:
                """只读取服务端实际版本来证明连接成功，迁移或结构故障随后在独立阶段报告。"""
                with connections[alias].cursor() as cursor:
                    cursor.execute("SELECT VERSION()")
                    return str(cursor.fetchone()[0])

            async def read_version() -> str | None:
                """保留本次连接结果供当前探针读取，并结算已超过 HTTP 期限的驱动失败。"""
                try:
                    return await run_orm_connection(alias, version_query)
                except (DatabaseError, OSError):
                    return None

            self._version_worker = asyncio.create_task(read_version())
            async with asyncio.timeout_at(started + _DATABASE_SECONDS) as deadline:
                version = await asyncio.shield(self._version_worker)
                if version is None:
                    return result
                result["database"] = True
                result["mysqlVersion"] = version.startswith("8.4.") and "mariadb" not in version.lower()
                deadline.reschedule(started + _SCHEMA_WAIT_SECONDS)
                result["schema"] = await self._structure()
        except (DatabaseError, TimeoutError, OSError, ValueError):
            pass
        return result

    async def _structure(self) -> bool:
        """复用刚完成的核验或同一在途任务，当前 HTTP 的期限不取消完整结构扫描。"""
        if self._schema_result is not None:
            completed, verified = self._schema_result
            if monotonic() - completed < 1:
                return verified
        if self._schema_worker is None or self._schema_worker.done():
            self._schema_worker = asyncio.create_task(self._scan_structure())
        return await asyncio.shield(self._schema_worker)

    async def _scan_structure(self) -> bool:
        from srv.persistence.schema_integrity import inspect_schema_integrity, installed_heads

        started = monotonic()
        try:
            alias = orm_alias(self.settings, probe_timeout=_STRUCTURE_SCAN_SECONDS)

            def scan() -> tuple[bool, str | None]:
                """在一个物理连接内核对迁移头、安装单例和实际结构，并返回该次核验观察的文件卷身份。"""
                connection = connections[alias]
                if installed_heads(connection) != packaged_heads():
                    return False, None
                with connection.cursor() as cursor:
                    cursor.execute(
                        "SELECT IF(has_file_volume_id, file_volume_id, NULL) "
                        "FROM veriq_installation WHERE singleton_key=1"
                    )
                    installed = cursor.fetchone()
                if installed is None:
                    return False, None
                return not inspect_schema_integrity(connection), installed[0]

            verified, volume_id = await run_orm_connection(alias, scan)
        except (DatabaseError, OSError, ValueError):
            verified, volume_id = False, None
        completed = monotonic()
        verified = verified and completed - started <= _STRUCTURE_SCAN_SECONDS
        self._file_volume_id = volume_id if verified else None
        self._schema_result = (completed, verified)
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
        if self.settings.artifact_backend == "FILE":
            return file_probe(self.settings.artifact_directory)
        config = self.settings
        if not config.artifact_s3_bucket or config.readiness_s3_strategy == "disabled":
            return False
        import boto3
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
            # 读对象策略校验要求对象键；若绕过校验且键为 None，跳过对象请求并通过下方清理关闭客户端。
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
        previous = self._workers.get(name)
        if previous is not None:
            if not previous.done():
                return False
            previous.result()

        async def work() -> bool:
            try:
                return bool(await asyncio.to_thread(function))
            except (OSError, ValueError):
                return False
            except Exception as error:
                from botocore.exceptions import BotoCoreError, ClientError

                if isinstance(error, (BotoCoreError, ClientError)):
                    return False
                raise

        worker = asyncio.create_task(work())
        self._workers[name] = worker
        try:
            async with asyncio.timeout(2):
                return await asyncio.shield(worker)
        except TimeoutError:
            return False

    async def _check(self) -> dict[str, bool]:
        defaults = {"database": False, "mysqlVersion": False, "schema": False}
        deadline = asyncio.get_running_loop().time() + _RESPONSE_SECONDS
        if self._database_worker is None or self._database_worker.done():
            if self._database_worker is not None:
                self._database_worker.result()
            self._database_worker = asyncio.create_task(self._database())
            database_task = self._database_worker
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
        volume_id = self._file_volume_id
        if storage and self.settings.artifact_backend == "FILE" and volume_id is not None:

            def verify_mount() -> bool:
                try:
                    check_volume(Path(self.settings.artifact_directory), volume_id)
                except Problem:
                    return False
                return True

            try:
                async with asyncio.timeout_at(deadline):
                    storage = await self._blocking("file-volume", verify_mount)
            except TimeoutError:
                storage = False
        for task in pending:
            if task is not database_task:
                task.cancel()
        self._result = {**database, "static": static, "storage": storage}
        # 重用结构结果时，外层缓存不得续延该证据的有效期。
        self._completed = (
            self._schema_result[0]
            if database["schema"] and self._schema_result is not None
            else monotonic()
        )
        return self._result

    async def close(self) -> None:
        """停止接收新就绪检查并等待本应用已经拥有的检查和阻塞工作释放描述符，线程中的文件系统或凭据发现无法被强行终止，
        因此关闭过程不承诺硬终止内核调用。
        """
        self._closed = True
        if self._flight:
            await asyncio.gather(self._flight, return_exceptions=True)
        if self._database_worker:
            await asyncio.gather(self._database_worker, return_exceptions=True)
        if self._version_worker:
            await asyncio.gather(self._version_worker, return_exceptions=True)
        if self._schema_worker:
            await asyncio.gather(self._schema_worker, return_exceptions=True)
        await asyncio.gather(*self._workers.values(), return_exceptions=True)
