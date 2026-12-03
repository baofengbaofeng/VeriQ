"""Artifact storage locates objects by workspace, digest, and publish incarnation.

The file and S3 backends perform the same integrity checks and retirement barriers. The download
service rechecks current workspace permission and attempt association; offline artifacts must also
match a single declaration in the import manifest.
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
    """Identify offline evidence by the same item's path, digest, size, and kind.

    Uploads and manifests associate only when all four fields match.
    """

    @property
    def path(self) -> str:
        """Return the path spelling declared by the item in the offline evidence manifest.

        It matches upload records, while physical storage is still located by the digest key.
        """
        ...

    @property
    def sha256(self) -> str:
        """Return the content digest from the manifest or upload record.

        Even if the same path is replaced, it must still match the original bytes the evidence
        declaration points to.
        """
        ...

    @property
    def size_bytes(self) -> int:
        """Return the byte count declared by the manifest or verified on upload.

        It confirms the full content the reference expects and the boundaries needed when reading.
        """
        ...

    @property
    def kind(self) -> str:
        """Return the artifact kind declared by the item.

        If the same path and content serve another evidence kind, it must still match the
        corresponding manifest record separately.
        """
        ...


def listed_offline_artifact(document: dict[str, Any], upload: OfflineArtifactReference) -> bool:
    """Confirm one manifest item matches upload path, digest, size, and kind together.

    Offline import may then associate that upload with the given attempt.
    """
    return any(
        file["path"] == upload.path
        and file["sha256"] == upload.sha256
        and file["sizeBytes"] == upload.size_bytes
        and file.get("kind") == upload.kind
        for file in document.get("artifacts", [])
    )


def key(workspace: str, digest: str, incarnation: str | None = None) -> str:
    """Build the object key only from the canonical workspace UUID, hex digest, and optional incarnation.

    This provides both workspace isolation and incarnation separation.
    """
    if str(UUID(workspace)) != workspace or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("INVALID_ARTIFACT_KEY")
    if incarnation is not None and str(UUID(incarnation)) != incarnation:
        raise ValueError("INVALID_ARTIFACT_INCARNATION")
    return f"{workspace}/{digest}" + (f".{incarnation}" if incarnation else "")


def verify(content: bytes, digest: str, size: int) -> bytes:
    """Shared read/write content verification for artifact bytes.

    Raw bytes are returned only when the size is within the agreed limit and both the actual byte
    count and SHA-256 match.
    """
    if size > MAX_FILE or len(content) != size or sha256(content).hexdigest() != digest:
        raise ValueError("INVALID_ARTIFACT_BYTES")
    return content


class ArtifactStore(Protocol):
    """File and object storage share workspace and incarnation identity.

    Callers decide whether to read, delete, or write a retirement barrier based on publish state.
    """

    async def put(
        self, workspace: str, digest: str, content: bytes, incarnation: str | None = None
    ) -> None:
        """Write digest-matched bytes to the given workspace and incarnation.

        Repeated writes to the same object continue verifying the existing content.
        """
        ...

    async def read(
        self, workspace: str, digest: str, size: int, incarnation: str | None = None
    ) -> bytes:
        """Read the given incarnation and recheck the declared size and digest.

        The caller may continue responding only after receiving verified bytes.
        """
        ...

    async def delete(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """Delete only the physical object for the caller-specified workspace and incarnation.

        Maintenance tasks may safely retry the same object key after it no longer exists.
        """
        ...

    async def retire(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """Keep a verifiable empty-object barrier at the original incarnation key.

        A late conditional write can then not recreate a retired real artifact.
        """
        ...


class FileArtifactStore:
    """The local backend stores artifacts in private workspace directories.

    Writes and retirements sync a copy first, then atomically update the target key for the
    incarnation.
    """

    def __init__(self, root: Path, volume_id: str | None = None):
        """Store the absolute storage root and confirmed volume identity.

        Later access checks that the volume is still bound to the installation before joining
        workspace object keys.
        """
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
        """Before upgrading the binding, check every deleted incarnation still has a zero-byte retirement barrier.

        This prevents a directory with missing history from becoming the installation's authoritative
        volume.
        """
        path = self._path(workspace, digest, incarnation)
        if not path.is_file() or path.stat().st_size != 0:
            raise ValueError("Missing retired artifact barrier")

    async def put(
        self, workspace: str, digest: str, content: bytes, incarnation: str | None = None
    ) -> None:
        """First verify content and sync a temporary file, then publish the target with an exclusive link.

        If the target already exists, recheck its actual bytes.
        """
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
        """After checking the volume and path, read at most the expected size plus one byte.

        Appended trailing content that mismatches the digest or size is always rejected.
        """
        return await asyncio.to_thread(self.read_verified, workspace, digest, size, incarnation)

    def read_verified(
        self, workspace: str, digest: str, size: int, incarnation: str | None = None
    ) -> bytes:
        """Synchronously verify the file boundary, length, and content digest for the same storage instance."""
        path = self._path(workspace, digest, incarnation)
        with path.open("rb") as stream:
            return verify(stream.read(min(size, MAX_FILE) + 1), digest, size)

    async def delete(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """Maintenance deletes local artifact objects by workspace and incarnation.

        A missing target counts as success, allowing safe retry of the same task.
        """
        await asyncio.to_thread(self._path(workspace, digest, incarnation).unlink, missing_ok=True)

    async def retire(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """Atomically replace the original incarnation target with the synced zero-byte barrier.

        The parent directory is synced, keeping the object key observable to late writes.
        """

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
    """S3-compatible backend; object keys isolate Workspace, and delete/retire map object lifecycle operations.

    S3ArtifactStore

    Report or evidence access: raw artifact and structured report permissions must be checked separately to prevent
    unauthorized Trace downloads.
    """

    def __init__(self, bucket: str, endpoint: str | None = None, region: str = "us-east-1"):
        """Store bucket, endpoint, and region; create the client lazily to avoid crashing without configuration.

        __init__

        Report or evidence access: raw artifact and structured report permissions must be checked separately to prevent
        unauthorized Trace downloads.
        """
        self.bucket, self.endpoint, self.region = bucket, endpoint, region
        self._client: Any = None

    @property
    def client(self) -> Any:
        """Build the boto3 client lazily for the configured bucket.

        endpoint may serve compatible implementations and local tests. client
        Report or evidence access: raw artifact and structured report permissions must be checked
        separately to prevent unauthorized

        Trace downloads.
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
        """Upload the object after verification under the caller's fixed key.

        The key contains Workspace and digest with an optional incarnation suffix. put
        Report or evidence access: raw artifact and structured report permissions must be checked
        separately to prevent unauthorized Trace downloads.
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
        """Download the object and reverify digest and size; a mismatch counts as corruption.

        S3ArtifactStore.read follows this file's boundary and returns a stable Problem on failure. read
        Report or evidence access: raw artifact and structured report permissions must be checked
        separately to prevent unauthorized

        Trace downloads.
        """
        return await asyncio.to_thread(
            self._read, key(workspace, digest, incarnation), digest, size
        )

    async def delete(self, workspace: str, digest: str, incarnation: str | None = None) -> None:
        """Delete the object key; absence counts as idempotent success.

        S3ArtifactStore.delete follows this file's boundary and returns a stable Problem on failure.
        delete
        Report or evidence access: raw artifact and structured report permissions must be checked
        separately to prevent unauthorized

        Trace downloads.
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
        """Write zero bytes and retirement metadata at the original incarnation key.

        A late conditional write still observes the placeholder and refuses to overwrite.
        """
        await asyncio.to_thread(self._mutate, "retire", key(workspace, digest, incarnation))
