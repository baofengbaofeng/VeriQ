"""制品存储以工作区、摘要及发布代际定位对象，文件与 S3 后端执行相同的完整性检查和退役屏障。

下载服务复核当前工作区权限与尝试关联，离线制品还须匹配导入清单中的单条声明。
"""

import asyncio
import os
import re
import tempfile
from hashlib import sha256
from pathlib import Path
from typing import Any, Protocol
from uuid import UUID
from srv.core.file_volume import check_volume
from srv.core.outbound import s3_operation

MAX_FILE = 32 * 1024 * 1024
RAW_KINDS = {"TRACE", "HTML", "SCREENSHOT", "DOWNLOAD", "LOG", "JUNIT"}


class OfflineArtifactReference(Protocol):
    """以同一项的路径、摘要、大小和种类识别离线证据，上传和清单仅在四个字段都一致时建立关联。"""

    @property
    def path(self) -> str:
        """返回条目在离线证据清单声明的路径拼写，用于与上传记录匹配，实体存储仍由摘要键定位。"""
        ...

    @property
    def sha256(self) -> str:
        """返回清单或上传记录的内容摘要，使同一路径被替换后仍须匹配该证据声明所指向的原始字节。"""
        ...

    @property
    def size_bytes(self) -> int:
        """返回清单声明或上传核验得到的字节数，用来确认引用所期待的完整内容及读取时需要的边界。"""
        ...

    @property
    def kind(self) -> str:
        """返回条目声明的制品类型，使同一路径和内容用于另一类证据时仍需与相应清单记录分别匹配。"""
        ...


def listed_offline_artifact(document: dict[str, Any], upload: OfflineArtifactReference) -> bool:
    """确认同一清单项同时对应上传路径、摘要、大小和类型，再允许离线导入把该上传关联到指定尝试。"""
    return any(
        file["path"] == upload.path
        and file["sha256"] == upload.sha256
        and file["sizeBytes"] == upload.size_bytes
        and file.get("kind") == upload.kind
        for file in document.get("artifacts", [])
    )


def key(workspace: str, digest: str, incarnation: str | None = None) -> str:
    """仅从规范工作区 UUID、十六进制摘要及可选发布代际构造对象键，兼顾工作区隔离与代际区分。"""
    if str(UUID(workspace)) != workspace or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("INVALID_ARTIFACT_KEY")
    if incarnation is not None and str(UUID(incarnation)) != incarnation:
        raise ValueError("INVALID_ARTIFACT_INCARNATION")
    return f"{workspace}/{digest}" + (f".{incarnation}" if incarnation else "")


def verify(content: bytes, digest: str, size: int) -> bytes:
    """读写共用内容核验，只有大小在约定上限内且实际字节数与 SHA-256 均匹配时才返回原始字节。"""
    if size > MAX_FILE or len(content) != size or sha256(content).hexdigest() != digest:
        raise ValueError("INVALID_ARTIFACT_BYTES")
    return content


class ArtifactStore(Protocol):
    """文件与对象存储共用工作区和代际身份，调用方依据发布状态决定读取、删除或写入退役屏障。"""

    async def put(
        self, workspace: str, digest: str, content: bytes, incarnation: str | None = None
    ) -> None:
        """在指定工作区和代际写入已匹配摘要的字节，重复写入同一对象时继续核验已存在的内容。"""
        ...

    async def read(
        self, workspace: str, digest: str, size: int, incarnation: str | None = None
    ) -> bytes:
        """读取指定代际的内容并重新核对声明大小及摘要，调用方只有收到通过复核的字节才可继续响应。"""
        ...

    async def delete(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """只删除调用方指定工作区和代际的实体对象，允许维护任务安全重试已经不存在的相同对象键。"""
        ...

    async def retire(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """在原代际键上保留可验证的空对象屏障，使迟到的条件写入无法重新创建已退役的真实制品。"""
        ...


class FileArtifactStore:
    """本地后端用私有工作区目录保存制品，写入和退役都先同步副本，再原子更新相应代际的目标键。"""

    def __init__(self, root: Path, volume_id: str | None = None):
        """保存绝对存储根和确认的卷身份，后续访问在拼接工作区对象键前核对该卷仍为安装所绑定。"""
        self.root = root.absolute()
        self.volume_id = volume_id

    def _path(self, workspace: str, digest: str, incarnation: str | None = None) -> Path:
        if self.volume_id is not None:
            check_volume(self.root, self.volume_id)
        path = self.root / key(workspace, digest, incarnation)
        if path.parent.is_symlink() or path.is_symlink():
            raise ValueError("UNSAFE_ARTIFACT_PATH")
        return path

    def check_retired(self, workspace: str, digest: str, incarnation: str | None) -> None:
        """升级绑定前逐代核对已经完成删除的对象仍有零字节退役屏障，防止缺失历史的目录成为安装的权威卷。"""
        path = self._path(workspace, digest, incarnation)
        if not path.is_file() or path.stat().st_size != 0:
            raise ValueError("Missing retired artifact barrier")

    async def put(
        self, workspace: str, digest: str, content: bytes, incarnation: str | None = None
    ) -> None:
        """先校验内容并同步临时文件，再用排他链接发布目标，目标已存在时重新核对它的实际字节。"""
        verify(content, digest, len(content))

        def write() -> None:
            path = self._path(workspace, digest, incarnation)
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".stage-")
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(content)
                    stream.flush()
                    os.fsync(stream.fileno())
                try:
                    os.link(temporary, path)
                except FileExistsError:
                    verify(path.read_bytes(), digest, len(content))
                directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                os.unlink(temporary)

        await asyncio.to_thread(write)

    async def read(
        self, workspace: str, digest: str, size: int, incarnation: str | None = None
    ) -> bytes:
        """在核对卷与路径后读取至多期望大小再加一字节，确保尾部追加内容与摘要或大小不符都会拒绝。"""
        return await asyncio.to_thread(self.read_verified, workspace, digest, size, incarnation)

    def read_verified(
        self, workspace: str, digest: str, size: int, incarnation: str | None = None
    ) -> bytes:
        """同步验证同一存储实例的文件边界、长度及内容摘要。"""
        path = self._path(workspace, digest, incarnation)
        with path.open("rb") as stream:
            return verify(stream.read(min(size, MAX_FILE) + 1), digest, size)

    async def delete(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """维护任务按工作区和代际删除本地制品对象，目标已经缺失时视为成功，允许安全重试同一任务。"""
        await asyncio.to_thread(self._path(workspace, digest, incarnation).unlink, missing_ok=True)

    async def retire(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """将已同步的零字节屏障原子替换到原代际目标并同步父目录，保留迟到写入仍能观察到的对象键。"""

        def barrier() -> None:
            path = self._path(workspace, digest, incarnation)
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".retire-")
            try:
                with os.fdopen(fd, "wb") as stream:
                    os.fsync(stream.fileno())
                os.replace(temporary, path)
                directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                Path(temporary).unlink(missing_ok=True)

        await asyncio.to_thread(barrier)


class S3ArtifactStore:
    """S3 兼容后端，对象键隔离 Workspace，delete/retire 映射对象生命周期操作。
    S3ArtifactStore

    处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载 Trace。
    """

    def __init__(self, bucket: str, endpoint: str | None = None, region: str = "us-east-1"):
        """保存 bucket、endpoint 与 region，惰性创建客户端以免无配置崩溃。
        __init__

        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载 Trace。
        """
        self.bucket, self.endpoint, self.region = bucket, endpoint, region
        self._client: Any = None

    @property
    def client(self) -> Any:
        """构造 boto3 客户端；endpoint 可用于兼容实现与本地测试。client
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载

        Trace。
        """
        if self._client is None:
            import boto3
            from botocore.config import Config

            self._client = boto3.client(
                "s3",
                endpoint_url=self.endpoint,
                region_name=self.region,
                config=Config(
                    connect_timeout=5,
                    read_timeout=15,
                    retries={"max_attempts": 1},
                    s3={"addressing_style": "path"},
                ),
            )
        return self._client

    async def put(
        self, workspace: str, digest: str, content: bytes, incarnation: str | None = None
    ) -> None:
        """校验后上传对象，键含 Workspace 与 digest，可选 incarnation 后缀。put
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，

        避免越权下载 Trace。
        """
        from botocore.exceptions import ClientError

        verify(content, digest, len(content))
        object_key = key(workspace, digest, incarnation)

        def write() -> None:
            try:
                with s3_operation("storage.put"):
                    self.client.put_object(
                        Bucket=self.bucket,
                        Key=object_key,
                        Body=content,
                        IfNoneMatch="*",
                        ContentType="application/octet-stream",
                    )
            except ClientError as exc:
                if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
                    raise
                self._read(object_key, digest, len(content))

        await asyncio.to_thread(write)

    def _read(self, object_key: str, digest: str, size: int) -> bytes:
        with s3_operation("storage.get"):
            result = self.client.get_object(Bucket=self.bucket, Key=object_key)
            try:
                return verify(result["Body"].read(min(size, MAX_FILE) + 1), digest, size)
            finally:
                result["Body"].close()

    async def read(
        self, workspace: str, digest: str, size: int, incarnation: str | None = None
    ) -> bytes:
        """下载对象并复验摘要大小，不匹配则视为损坏，S3ArtifactStore.read 遵守本文件边界，失败返回稳定 Problem。read
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载

        Trace。
        """
        return await asyncio.to_thread(
            self._read, key(workspace, digest, incarnation), digest, size
        )

    async def delete(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """删除对象键；不存在视为幂等成功，S3ArtifactStore.delete 遵守本文件边界，失败返回稳定 Problem。delete
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载

        Trace。
        """
        await asyncio.to_thread(self._mutate, "delete", key(workspace, digest, incarnation))

    def _mutate(self, operation: str, object_key: str) -> None:
        with s3_operation(f"storage.{operation}"):
            if operation == "delete":
                self.client.delete_object(Bucket=self.bucket, Key=object_key)
            else:
                self.client.put_object(
                    Bucket=self.bucket,
                    Key=object_key,
                    Body=b"",
                    ContentType="application/octet-stream",
                    Metadata={"veriq-retired": "true"},
                )

    async def retire(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """在原代际对象键写入零字节及退役元数据，使迟到的条件写入仍能观察到占位并拒绝覆盖。"""
        await asyncio.to_thread(self._mutate, "retire", key(workspace, digest, incarnation))
