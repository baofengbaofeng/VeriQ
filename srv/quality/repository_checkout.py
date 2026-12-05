"""Read bounded evidence from the exact branch of an approved workspace Git source."""

from __future__ import annotations

import asyncio
from base64 import b64decode, b64encode
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
import ipaddress
from itertools import islice
import os
from pathlib import Path, PurePosixPath
import re
import shlex
from shutil import rmtree, which
import signal
import sys
from typing import Any
from urllib.parse import SplitResult, urlsplit
from uuid import uuid4

from srv.core.log_format import redact_log_text
from srv.quality.source_paths import exact_source_path

_DESTINATION_INVALID = "GIT_REPOSITORY_INVALID_DESTINATION"
_SELECTION_INVALID = "GIT_REPOSITORY_INVALID_SELECTION"
_REVISION_CHANGED = "GIT_REPOSITORY_REVISION_CHANGED"
_SOURCE_UNAVAILABLE = "GIT_REPOSITORY_SOURCE_UNAVAILABLE"
_FILE_UNAVAILABLE = "GIT_REPOSITORY_FILE_UNAVAILABLE"
_TIME_LIMIT = 20
_PACK_LIMIT = 128 * 1024 * 1024
_TREE_LIMIT = 64 * 1024
_FILE_LIMIT = 256 * 1024
_EXCERPT_LIMIT = 2048
_PATH_LIMIT = 512
_LIST_LIMIT = 100
_COMMIT = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]")
_BINARY_TEXT = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
_HOST_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_SSH_USER = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}")
_SSH_PATH = re.compile(r"/[a-zA-Z0-9._/-]+")
_HOST_KEY_TYPES = {
    "ssh-ed25519",
    "ssh-rsa",
    *(f"ecdsa-sha2-nistp{size}" for size in (256, 384, 521)),
}
_ENTER_SCOPE = (
    "import os,resource,sys; fd=int(sys.argv[1]); limit=int(sys.argv[2]); "
    "os.fchdir(fd); os.close(fd); "
    "resource.setrlimit(resource.RLIMIT_FSIZE,(limit,limit)); "
    "os.execv(sys.argv[3],sys.argv[3:])"
)
_GIT_ENV = {
    "LC_ALL": "C",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_NO_LAZY_FETCH": "1",
    "GIT_LITERAL_PATHSPECS": "1",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_ALLOW_PROTOCOL": "",
    "GIT_DIR": "repository",
}


class RepositoryCheckoutError(Exception):
    """Report a stable failure without local paths, supplied values or Git output."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _host_port(url: SplitResult) -> str:
    host = url.hostname
    if not host or url.port == 0:
        raise ValueError("Invalid repository host or port")
    if ":" in host:
        if "%" in host:
            raise ValueError("Invalid repository host")
        host = f"[{ipaddress.IPv6Address(host).compressed}]"
    elif len(host) > 253 or not all(_HOST_LABEL.fullmatch(label) for label in host.split(".")):
        raise ValueError("Invalid repository host")
    return f"{host}:{url.port or (443 if url.scheme == 'https' else 22)}"


def _https_origin(value: str) -> str | None:
    try:
        origin = urlsplit(value)
        if (
            origin.scheme == "https"
            and origin.path in {"", "/"}
            and origin.username is None
            and not any(char.isspace() or char in "\\?#" for char in value)
            and not _CONTROL.search(value)
        ):
            return _host_port(origin)
    except ValueError:
        pass
    return None


def _valid_branch(branch: object) -> bool:
    return (
        isinstance(branch, str)
        and 0 < len(branch) <= 200
        and branch not in {"HEAD", "@"}
        and not branch.startswith(("-", "refs/"))
        and not branch.endswith(".")
        and ".." not in branch
        and "@{" not in branch
        and not _CONTROL.search(branch)
        and not any(char.isspace() or char in "~^:?*[\\" for char in branch)
        and all(
            part and not part.startswith(".") and not part.endswith(".lock")
            for part in branch.split("/")
        )
    )


def _valid_host_key(value: str) -> bool:
    try:
        algorithm, encoded = value.split(" ")
        data = b64decode(encoded, validate=True)
    except ValueError:
        return False
    label = algorithm.encode()
    prefix = len(label).to_bytes(4, "big") + label
    return algorithm in _HOST_KEY_TYPES and len(data) > len(prefix) and data.startswith(prefix)


def _valid_username(username: object) -> bool:
    return (
        isinstance(username, str)
        and 0 < len(username) <= 128
        and ":" not in username
        and not _CONTROL.search(username)
    )


def validate_repository_destination(
    config: dict[str, Any], *, https_origins: Sequence[str], ssh_hosts: Mapping[str, str]
) -> None:
    """Validate a branch, transport and authentication mode against installation policy."""
    value = config.get("url")
    auth = config.get("auth")
    username = config.get("username")
    if (
        not isinstance(value, str)
        or len(value) > 512
        or _CONTROL.search(value)
        or any(char.isspace() or char in "\\?#" for char in value)
    ):
        raise ValueError("Invalid repository URL")
    if not _valid_branch(config.get("branch")) or config.get("role") not in ("SOURCE", "KNOWLEDGE"):
        raise ValueError("Invalid repository branch or role")
    if username is not None and not _valid_username(username):
        raise ValueError("Invalid repository username")

    url = urlsplit(value)
    address = _host_port(url)
    if url.path in {"", "/"} or url.password is not None:
        raise ValueError("Invalid repository URL")

    if url.scheme == "https" and auth in ("NONE", "HTTPS_TOKEN") and url.username is None:
        if any(_https_origin(origin) == address for origin in https_origins):
            return

    if url.scheme == "ssh" and auth == "SSH_KEY":
        host_key = ssh_hosts.get(address)
        user = url.username or username or "git"
        relative = PurePosixPath(url.path)
        if username is not None and url.username is not None and username != url.username:
            raise ValueError("Invalid repository username")
        if not _SSH_PATH.fullmatch(url.path) or relative.as_posix() != url.path:
            raise ValueError("Invalid repository path")
        if (
            host_key
            and _valid_host_key(host_key)
            and _SSH_USER.fullmatch(user)
            and ".." not in relative.parts
        ):
            return

    raise ValueError("Repository host or authentication mode is not approved")


@contextmanager
def _private_checkout(directory: Path) -> Iterator[int]:
    """Create a disposable checkout under an exact private service directory."""
    path = exact_source_path(str(directory))
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open("/", flags)
    try:
        for component in path.parts[1:]:
            try:
                child = os.open(component, flags, dir_fd=parent)
            except FileNotFoundError:
                try:
                    os.mkdir(component, mode=0o700, dir_fd=parent)
                except FileExistsError:
                    pass
                child = os.open(component, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        scope = os.fstat(parent)
        if scope.st_uid != os.geteuid() or scope.st_mode & 0o077:
            raise RepositoryCheckoutError(_SOURCE_UNAVAILABLE)
        name = f"checkout-{uuid4().hex}"
        os.mkdir(name, mode=0o700, dir_fd=parent)
        try:
            child = os.open(name, flags, dir_fd=parent)
            try:
                yield child
            finally:
                os.close(child)
        finally:
            rmtree(name, dir_fd=parent)
    finally:
        os.close(parent)


def _private_file(directory: int, name: str, content: str) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(name, flags, mode=0o600, dir_fd=directory)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write(content)


def _encoded_basic_auth(config: dict[str, Any], secret: str) -> str:
    username = config.get("username") or "x-access-token"
    return b64encode(f"{username}:{secret}".encode()).decode("ascii")


def _ssh_command(directory: int, address: str, host_key: str, secret: str) -> str:
    ssh = which("ssh")
    if not ssh or not os.path.isabs(ssh):
        raise RepositoryCheckoutError(_SOURCE_UNAVAILABLE)
    hostname, port = address.rsplit(":", 1)
    hostname = hostname.strip("[]")
    known_host = hostname if port == "22" else f"[{hostname}]:{port}"
    _private_file(directory, "known_hosts", f"{known_host} {host_key}\n")
    _private_file(directory, "identity", secret.rstrip("\r\n") + "\n")
    return shlex.join(
        [
            ssh,
            "-F",
            os.devnull,
            "-T",
            "-a",
            "-x",
            "-i",
            "identity",
            "-o",
            "UserKnownHostsFile=known_hosts",
            "-o",
            f"GlobalKnownHostsFile={os.devnull}",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "BatchMode=yes",
            "-o",
            "PreferredAuthentications=publickey",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "IdentityAgent=none",
            "-o",
            "UpdateHostKeys=no",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ConnectTimeout=8",
        ]
    )


def _fetch_environment(
    config: dict[str, Any], secret: str | None, directory: int, ssh_hosts: Mapping[str, str]
) -> tuple[str, dict[str, str]]:
    value = config["url"]
    url = urlsplit(value)
    auth = config["auth"]
    if auth == "NONE" and secret is not None:
        raise RepositoryCheckoutError(_DESTINATION_INVALID)
    if auth != "NONE" and (not secret or len(secret) > 32 * 1024 or "\x00" in secret):
        raise RepositoryCheckoutError(_DESTINATION_INVALID)

    env = _GIT_ENV | {"GIT_ALLOW_PROTOCOL": url.scheme}
    options = {"fetch.fsckObjects": "true", "fetch.unpackLimit": "1"}
    if url.scheme == "https":
        options.update({"http.followRedirects": "false", "http.proxy": "", "credential.helper": ""})
        if secret:
            if _CONTROL.search(secret):
                raise RepositoryCheckoutError(_DESTINATION_INVALID)
            options["http.extraHeader"] = (
                f"Authorization: Basic {_encoded_basic_auth(config, secret)}"
            )
    else:
        assert secret is not None
        address = _host_port(url)
        env["GIT_SSH_COMMAND"] = _ssh_command(directory, address, ssh_hosts[address], secret)
        env["GIT_SSH_VARIANT"] = "ssh"
        username = url.username or config.get("username") or "git"
        value = f"ssh://{username}@{address}{url.path}"

    env["GIT_CONFIG_COUNT"] = str(len(options))
    for index, (key, option) in enumerate(options.items()):
        env[f"GIT_CONFIG_KEY_{index}"] = key
        env[f"GIT_CONFIG_VALUE_{index}"] = option
    return value, env


async def _git(  # pylint: disable=too-many-arguments
    git: str,
    directory: int,
    *arguments: str,
    limit: int = 1024,
    env: dict[str, str] | None = None,
    prefix: bool = False,
    error: str = _SOURCE_UNAVAILABLE,
) -> bytes:
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-I",
        "-c",
        _ENTER_SCOPE,
        str(directory),
        str(_PACK_LIMIT),
        git,
        "--no-pager",
        "-c",
        "core.hooksPath=/dev/null",
        *arguments,
        env=env if env is not None else _GIT_ENV,
        pass_fds=(directory,),
        start_new_session=True,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    assert process.stdout is not None
    try:
        output = await process.stdout.readexactly(limit + 1)
        if prefix:
            return output[:limit]
    except asyncio.IncompleteReadError as output:
        if await process.wait() == 0:
            return output.partial
    finally:
        if process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await process.communicate()
    raise RepositoryCheckoutError(error)


def _valid_path(path: str) -> bool:
    selected = PurePosixPath(path)
    return (
        0 < len(path) <= _PATH_LIMIT
        and not selected.is_absolute()
        and bool(selected.parts)
        and selected.as_posix() == path
        and ".." not in selected.parts
        and "\\" not in path
        and not _CONTROL.search(path)
    )


def _tree_entries(raw: bytes) -> Iterator[tuple[str, str]]:
    # Drop the last segment, which may be a truncated entry from a bounded tree read.
    for entry in raw.split(b"\x00")[:-1]:
        metadata, _, label = entry.partition(b"\t")
        mode, _, object_id = metadata.partition(b" blob ")
        if mode not in {b"100644", b"100755"}:
            continue
        try:
            path = label.decode("utf-8")
            oid = object_id.decode("ascii")
        except UnicodeError:
            continue
        if _valid_path(path) and _COMMIT.fullmatch(oid):
            yield path, oid


def _secret_pattern(config: dict[str, Any], secret: str | None) -> re.Pattern[str] | None:
    if not secret:
        return None
    variants = {secret}
    if config["auth"] == "HTTPS_TOKEN":
        variants.add(_encoded_basic_auth(config, secret))
    else:
        variants.update(line for line in secret.splitlines() if len(line) >= 16)
    return re.compile("|".join(map(re.escape, sorted(variants, key=len, reverse=True))))


def _hide_secret(value: str, secret: re.Pattern[str] | None) -> str:
    if secret:
        return secret.sub(lambda match: "***" + "\n" * match[0].count("\n"), value)
    return value


def _line_excerpt(
    content: str, start_line: int, secret: re.Pattern[str] | None
) -> dict[str, str | int]:
    lines = _hide_secret(content, secret).removesuffix("\n").split("\n")
    if start_line > len(lines):
        raise RepositoryCheckoutError(_FILE_UNAVAILABLE)

    selected = []
    remaining = _EXCERPT_LIMIT
    for line in islice(lines, start_line - 1, None):
        text = redact_log_text(line.removesuffix("\r"))
        selected.append(text[:remaining])
        remaining -= len(text) + 1
        if remaining <= 0:
            break
    return {
        "excerpt": "\n".join(selected),
        "startLine": start_line,
        "endLine": start_line + len(selected) - 1,
    }


async def _excerpt(  # pylint: disable=too-many-arguments
    git: str,
    directory: int,
    commit: str,
    path: str,
    *,
    start_line: int,
    secret: re.Pattern[str] | None,
) -> dict[str, str | int]:
    raw = await _git(
        git,
        directory,
        "ls-tree",
        "-z",
        "--full-tree",
        commit,
        "--",
        path,
        limit=4096,
        error=_FILE_UNAVAILABLE,
    )
    object_id = dict(_tree_entries(raw)).get(path)
    if not object_id:
        raise RepositoryCheckoutError(_FILE_UNAVAILABLE)

    raw = await _git(
        git, directory, "cat-file", "blob", object_id, limit=_FILE_LIMIT, error=_FILE_UNAVAILABLE
    )
    try:
        content = raw.decode("utf-8")
    except UnicodeError:
        raise RepositoryCheckoutError(_FILE_UNAVAILABLE) from None
    if _BINARY_TEXT.search(content):
        raise RepositoryCheckoutError(_FILE_UNAVAILABLE)
    return _line_excerpt(content, start_line, secret)


async def _fetch_branch(
    git: str,
    checkout: int,
    config: dict[str, Any],
    secret: str | None,
    ssh_hosts: Mapping[str, str],
) -> str:
    await _git(git, checkout, "init", "--bare", "--quiet", "--template=")
    url, environment = _fetch_environment(config, secret, checkout, ssh_hosts)
    await _git(
        git,
        checkout,
        "fetch",
        "--quiet",
        "--depth=1",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-auto-maintenance",
        "--no-write-fetch-head",
        "--",
        url,
        f"refs/heads/{config['branch']}:refs/veriq/evidence",
        env=environment,
    )
    raw = await _git(
        git, checkout, "rev-parse", "--verify", "refs/veriq/evidence^{commit}", limit=65
    )
    commit = raw.decode("ascii").strip()
    if not _COMMIT.fullmatch(commit):
        raise RepositoryCheckoutError(_SOURCE_UNAVAILABLE)
    return commit


async def inspect_repository(  # pylint: disable=too-many-arguments
    config: dict[str, Any],
    secret: str | None,
    *,
    directory: Path,
    https_origins: Sequence[str],
    ssh_hosts: Mapping[str, str],
    path: str | None = None,
    start_line: int = 1,
    expected_commit: str | None = None,
) -> dict[str, Any]:
    """Fetch one branch tip and read its tracked paths and an optional text excerpt."""
    try:
        validate_repository_destination(config, https_origins=https_origins, ssh_hosts=ssh_hosts)
    except ValueError:
        raise RepositoryCheckoutError(_DESTINATION_INVALID) from None
    if (
        start_line < 1
        or (path is not None and not _valid_path(path))
        or (expected_commit is not None and not _COMMIT.fullmatch(expected_commit))
    ):
        raise RepositoryCheckoutError(_SELECTION_INVALID)
    git = which("git")
    if not git or not os.path.isabs(git):
        raise RepositoryCheckoutError(_SOURCE_UNAVAILABLE)

    try:
        with _private_checkout(directory) as checkout:
            async with asyncio.timeout(_TIME_LIMIT):
                commit = await _fetch_branch(git, checkout, config, secret, ssh_hosts)
                if expected_commit is not None and commit != expected_commit:
                    raise RepositoryCheckoutError(_REVISION_CHANGED)
                raw = await _git(
                    git,
                    checkout,
                    "ls-tree",
                    "-rz",
                    "--full-tree",
                    commit,
                    limit=_TREE_LIMIT,
                    prefix=True,
                )
                protected = _secret_pattern(config, secret)
                result: dict[str, Any] = {
                    "commit": commit,
                    "files": [
                        redact_log_text(_hide_secret(name, protected))
                        for name, _ in islice(_tree_entries(raw), _LIST_LIMIT)
                    ],
                }
                if path is not None:
                    result.update(
                        await _excerpt(
                            git, checkout, commit, path, start_line=start_line, secret=protected
                        ),
                        path=redact_log_text(_hide_secret(path, protected)),
                    )
                else:
                    try:
                        result.update(
                            await _excerpt(
                                git,
                                checkout,
                                commit,
                                "README.md",
                                start_line=start_line,
                                secret=protected,
                            ),
                            path="README.md",
                        )
                    except RepositoryCheckoutError:
                        pass
                return result
    except (OSError, TimeoutError, ValueError):
        raise RepositoryCheckoutError(_SOURCE_UNAVAILABLE) from None
