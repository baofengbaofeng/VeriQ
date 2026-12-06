"""Bind the random identifier on the artifact volume to the shared MySQL installation.

An independent empty volume cannot impersonate a registered one.
"""

import os
import stat
import tempfile
from pathlib import Path
from uuid import UUID, uuid4

from srv.core.problem import Problem


def check_volume(root: Path, expected: str) -> None:
    """Read the full registered identifier on the volume on every access.

    Refuse operations when the mount is missing, preventing a false deletion receipt from being generated in a local
    empty directory.
    """
    try:
        fd = os.open(root / ".veriq-volume", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            matches = stat.S_ISREG(os.fstat(fd).st_mode) and stream.read(37) == expected.encode()
    except OSError:
        matches = False
    if not matches:
        raise Problem(503, "ARTIFACT_VOLUME_MISMATCH", "Mount the registered artifact volume")


def sync_directory(path: Path) -> None:
    """Sync directory entries after publishing a file or replacing a storage barrier."""
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def initial_volume(root: Path) -> str:
    """Publish the already-written and synced volume identifier with a single hard link.

    If the database transaction rolls back, the next registration can verify the same identifier and retry.
    """
    marker = root / ".veriq-volume"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    volume_id = str(uuid4())
    fd, name = tempfile.mkstemp(dir=root, prefix=".volume-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(volume_id.encode())
            stream.flush()
            os.fsync(fd)
        try:
            os.link(name, marker)
        except FileExistsError:
            fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as existing:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise ValueError("Invalid artifact volume marker") from None
                volume_id = str(UUID(existing.read(37).decode("ascii")))
        check_volume(root, volume_id)
        sync_directory(root)
        return volume_id
    finally:
        os.unlink(name)
