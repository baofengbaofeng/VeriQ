"""The VeriQ backup directory stores database logical snapshots and artifact bytes as private regular files.

All paths resolve from a fixed snapshot root and reject links; manifest digests bind each payload so
full integrity verification completes before restore.
"""

import base64
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
import os
from pathlib import Path, PurePosixPath
import stat
from typing import Any


def encode_value(value: Any) -> dict[str, Any]:
    """Add an independent type tag to database column values.

    This prevents binary and timestamp values from losing precision in JSON and prevents the restorer
    from mistaking business JSON that happens to use the same key names for a special type or from
    performing any object deserialization.
    """
    if isinstance(value, bytes):
        return {"kind": "bytes", "value": base64.b64encode(value).decode("ascii")}
    if isinstance(value, datetime):
        return {"kind": "datetime", "value": value.isoformat(timespec="microseconds")}
    if isinstance(value, Decimal):
        return {"kind": "decimal", "value": str(value)}
    return {"kind": "json", "value": value}


def decode_value(value: dict[str, Any]) -> Any:
    """Decode only column types explicitly supported by the backup format and reject unknown tags.

    No pickle or executable SQL is used, so restore payloads can reach the target only through
    installed, verified physical column definitions, parameter binding, and database constraints.
    """
    if not isinstance(value, dict) or set(value) != {"kind", "value"}:
        raise ValueError("SNAPSHOT_VALUE_INVALID")
    kind, content = value["kind"], value["value"]
    if kind == "bytes":
        return base64.b64decode(content, validate=True)
    if kind == "datetime":
        return datetime.fromisoformat(content)
    if kind == "decimal":
        return Decimal(content)
    if kind == "json":
        return content
    raise ValueError("SNAPSHOT_VALUE_INVALID")


def private_file(path: Path, payload: bytes) -> None:
    """Exclusively create a file in an already controlled private directory and sync its bytes.

    An existing file fails outright rather than being truncated. Because backups contain decryption
    keys and password hashes, every payload always uses operator-exclusive read/write permissions.
    """
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with os.fdopen(
        os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb"
    ) as stream:
        stream.write(payload)
        stream.flush()
        os.fsync(stream.fileno())
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def safe_snapshot_file(root: Path, name: str) -> Path:
    """Accept only canonical relative POSIX file paths from the manifest, rejecting symlinks at every level.

    The snapshot root must also be a private real directory. Pre-restore digest verification and
    subsequent reads share this entry point; out-of-bounds payloads must not replace operator
    configuration.
    """
    relative = PurePosixPath(name)
    if (
        not name
        or relative.is_absolute()
        or str(relative) != name
        or any(part in {".", ".."} for part in relative.parts)
    ):
        raise ValueError("SNAPSHOT_PATH_INVALID")
    if root.is_symlink() or not root.is_dir() or root.stat().st_mode & 0o077:
        raise ValueError("SNAPSHOT_DIRECTORY_UNSAFE")
    current = root
    for part in relative.parts:
        current = current / part
        if current.is_symlink():
            raise ValueError("SNAPSHOT_PATH_UNSAFE")
    info = current.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise ValueError("SNAPSHOT_FILE_UNSAFE")
    return current


def file_digest(path: Path) -> str:
    """Compute the whole-file digest in fixed-size chunks without reading a snapshot or large artifact into memory.

    The final file is rejected again when opened, and a read error fails the whole backup or restore
    without producing a success receipt.
    """
    digest = sha256()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def inventory(root: Path) -> dict[str, dict[str, Any]]:
    """Register exact sizes and digests of all regular payloads after the backup write finishes.

    Links or special devices in the directory tree are rejected; the completion manifest itself is
    written separately later, and the CLI returns its digest to the operator as independent restore
    confirmation material.
    """
    result = {}
    for directory, directories, files in os.walk(root, followlinks=False):
        parent = Path(directory)
        if any((parent / name).is_symlink() for name in directories):
            raise ValueError("SNAPSHOT_LINK_UNSAFE")
        for name in files:
            path = parent / name
            relative = path.relative_to(root).as_posix()
            safe_snapshot_file(root, relative)
            result[relative] = {"size": path.stat().st_size, "sha256": file_digest(path)}
    return result


def copy_tree(source: Path, target: Path, *, existing_target: bool = False) -> None:
    """Recursively copy external artifacts through directory descriptors, preserving zero-byte retired objects.

    Any ancestor link, device file, or source file change is rejected. Copies use private target
    permissions and do not inherit executable bits or permissive access control from the backup.
    """
    source = source.absolute()
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for component in source.parts[1:]:
            child = os.open(
                component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor
            )
            os.close(descriptor)
            descriptor = child

        def copy_directory(directory_fd: int, destination: Path, *, root: bool = False) -> None:
            destination.mkdir(mode=0o700, parents=True, exist_ok=existing_target and root)
            for name in os.listdir(directory_fd):
                info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    child = os.open(
                        name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory_fd
                    )
                    try:
                        copy_directory(child, destination / name)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(info.st_mode):
                    source_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
                    with os.fdopen(source_fd, "rb") as reader:
                        target_fd = os.open(
                            destination / name,
                            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                            0o600,
                        )
                        with os.fdopen(target_fd, "wb") as writer:
                            before = os.fstat(reader.fileno())
                            while chunk := reader.read(1024 * 1024):
                                writer.write(chunk)
                            writer.flush()
                            os.fsync(writer.fileno())
                            after = os.fstat(reader.fileno())
                            if (before.st_ino, before.st_size, before.st_mtime_ns) != (
                                after.st_ino,
                                after.st_size,
                                after.st_mtime_ns,
                            ):
                                raise ValueError("SNAPSHOT_SOURCE_CHANGED")
                else:
                    raise ValueError("SNAPSHOT_SOURCE_UNSAFE")
            output_directory = os.open(destination, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(output_directory)
            finally:
                os.close(output_directory)

        copy_directory(descriptor, target, root=True)
    finally:
        os.close(descriptor)
