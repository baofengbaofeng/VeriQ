"""Read a text blob from an exact commit in an installation-approved bare Git mirror."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from hashlib import new as git_hash, sha256
import os
from pathlib import PurePosixPath
import re
from shutil import which
import stat
import sys
from typing import TYPE_CHECKING, Annotated
from urllib.parse import urlsplit

from pydantic import AfterValidator, StringConstraints

from srv.quality.source_paths import exact_source_path, open_source_directory

if TYPE_CHECKING:
    from srv.config.settings import Settings

_COMMIT = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_TEXT_LIMIT = 256 * 1024
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
_INVALID_BLOB_TEXT = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
_EXEC_FROM_FD = "import os,sys; fd=int(sys.argv[1]); os.fchdir(fd); os.close(fd); os.execv(sys.argv[2],sys.argv[2:])"
_ENV = {
    "LC_ALL": "C",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_NO_LAZY_FETCH": "1",
    "GIT_OPTIONAL_LOCKS": "0",
    "GIT_LITERAL_PATHSPECS": "1",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_ALLOW_PROTOCOL": "",
}


def validate_repository_url(value: str) -> str:
    """Validate a repository identity without resolving the host or normalizing the lookup key."""
    try:
        url = urlsplit(value)
        port = url.port
    except ValueError:
        raise ValueError("Git repository URL must use HTTPS without credentials") from None
    if (
        url.scheme != "https"
        or not url.hostname
        or port == 0
        or url.username is not None
        or url.password is not None
        or url.path in {"", "/"}
        or _CONTROL.search(value)
        or any(char.isspace() or char in "\\?#" for char in value)
    ):
        raise ValueError("Git repository URL must use HTTPS without credentials")
    return value


def _mirror_path(value: str) -> str:
    exact_source_path(value)
    return value


GitMirrorURL = Annotated[
    str, StringConstraints(max_length=512), AfterValidator(validate_repository_url)
]
GitMirrorPath = Annotated[str, StringConstraints(max_length=4096), AfterValidator(_mirror_path)]


@dataclass(frozen=True)
class GitMirrorFile:
    """The requested immutable blob text and its independent content digest."""

    commit: str
    path: str
    sha256: str
    text: str


class GitMirrorError(Exception):
    """A stable source failure without local paths or Git process output."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _exists(directory: int, name: str) -> bool:
    try:
        os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return True


def _check_mirror_layout(directory: int) -> None:
    if _exists(directory, "commondir") or not stat.S_ISREG(
        os.stat("config", dir_fd=directory, follow_symlinks=False).st_mode
    ):
        raise GitMirrorError("GIT_MIRROR_SOURCE_UNAVAILABLE")
    objects = os.open("objects", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        if not _exists(objects, "info"):
            return
        info = os.open("info", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=objects)
        try:
            if _exists(info, "alternates") or _exists(info, "http-alternates"):
                raise GitMirrorError("GIT_MIRROR_SOURCE_UNAVAILABLE")
        finally:
            os.close(info)
    finally:
        os.close(objects)


async def _git(git: str, directory: int, limit: int, *arguments: str) -> bytes:
    # The child enters the held directory before exec, so replacing the configured path cannot redirect Git.
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-I",
        "-c",
        _EXEC_FROM_FD,
        str(directory),
        git,
        "--no-pager",
        "--git-dir=.",
        *arguments,
        env=_ENV,
        pass_fds=(directory,),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    assert process.stdout is not None
    try:
        await process.stdout.readexactly(limit + 1)
    except asyncio.IncompleteReadError as output:
        if await process.wait() == 0:
            return output.partial
    finally:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            # Drain the bounded pipe buffer so killing an oversized response also completes transport shutdown.
            await process.communicate()
    raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE")


async def fetch_git_mirror_file(
    settings: Settings, source: str, commit: str, path: str
) -> GitMirrorFile:
    """Read one regular UTF-8 Git blob from a full SHA in the exact requested mirror."""
    root = settings.quality_git_mirrors.get(source)
    if root is None:
        raise GitMirrorError("GIT_MIRROR_SOURCE_UNKNOWN")
    relative = PurePosixPath(path)
    if (
        not _COMMIT.fullmatch(commit)
        or len(path) > 512
        or relative.is_absolute()
        or not relative.parts
        or ".." in relative.parts
        or relative.as_posix() != path
        or "\\" in path
        or _CONTROL.search(path)
    ):
        raise GitMirrorError("GIT_MIRROR_INVALID_SELECTION")
    git = which("git")
    if not git or not os.path.isabs(git):
        raise GitMirrorError("GIT_MIRROR_SOURCE_UNAVAILABLE")

    try:
        with open_source_directory(exact_source_path(root)) as directory:
            _check_mirror_layout(directory)
            async with asyncio.timeout(8):
                if await _git(git, directory, 8, "rev-parse", "--is-bare-repository") != b"true\n":
                    raise GitMirrorError("GIT_MIRROR_SOURCE_UNAVAILABLE")
                verified = await _git(
                    git,
                    directory,
                    65,
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    f"{commit}^{{commit}}",
                )
                if verified != commit.encode() + b"\n":
                    raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE")
                entry = await _git(
                    git, directory, 4096, "ls-tree", "-z", "--full-tree", commit, "--", path
                )
                metadata, _, label = entry.partition(b"\t")
                mode, blob, object_id = metadata.decode("ascii").split()
                if (
                    mode not in {"100644", "100755"}
                    or blob != "blob"
                    or not _COMMIT.fullmatch(object_id)
                ):
                    raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE")
                if label != path.encode("utf-8") + b"\x00":
                    raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE")
                size = int(await _git(git, directory, 24, "cat-file", "-s", object_id))
                if not 0 <= size <= _TEXT_LIMIT:
                    raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE")
                raw = await _git(git, directory, size, "cat-file", "blob", object_id)
    except (OSError, TimeoutError):
        raise GitMirrorError("GIT_MIRROR_SOURCE_UNAVAILABLE") from None
    except ValueError:
        raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE") from None

    algorithm = "sha1" if len(object_id) == 40 else "sha256"
    actual = git_hash(algorithm, f"blob {size}\0".encode() + raw, usedforsecurity=False)
    if len(raw) != size or actual.hexdigest() != object_id:
        raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE") from None
    if _INVALID_BLOB_TEXT.search(text):
        raise GitMirrorError("GIT_MIRROR_FILE_UNAVAILABLE")
    return GitMirrorFile(commit, path, sha256(raw).hexdigest(), text)
