"""The server-compilation executor creates a private directory per job.

It uses only approved release bytes and operator-pinned local tools and never touches device
authentication.
"""

import asyncio
import hashlib
import json
import os
import re
import signal
import stat
import tarfile
from collections.abc import Callable
from contextlib import ExitStack, suppress
from functools import lru_cache
from importlib import resources
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from srv.core.contracts import canonical_bytes, validate_schema
from srv.config.settings import Settings

_RELEASE_LIMIT = 128 * 1024 * 1024
_RESULT_LIMIT = 2 * 1024 * 1024
_SNAPSHOT_LIMIT = 16 * 1024 * 1024
_REQUIRED = frozenset(
    {"package.json", "package-lock.json", "dependencies.json", "engine/compiler.tgz"}
)
_MEMBER_SEGMENT = re.compile(r"[a-zA-Z0-9._-]+")
_SAFE_VENDOR = re.compile(r"vendor/[a-zA-Z0-9._-]+\.tgz")
_CODE = re.compile(r"[A-Z][A-Z_0-9]{0,79}")
_TSX_VERSION = "4.23.15"


class ServerCompileError(RuntimeError):
    """Dedicated compilation failures carry only stable error codes and contract-checked diagnostics.

    Private paths, environment, or source are never copied into the job response.
    """

    def __init__(self, code: str, diagnostics: list[dict[str, Any]] | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.diagnostics = diagnostics if diagnostics is not None else []


def _relative_parts(value: str) -> tuple[str, ...]:
    """All staged members use portable relative paths.

    Empty segments, parent directories, and content outside the locked artifact name character set
    are rejected.
    """
    parts = tuple(value.split("/"))
    if any(part in {".", ".."} or not _MEMBER_SEGMENT.fullmatch(part) for part in parts):
        raise ServerCompileError("UNSAFE_COMPILER_PATH")
    return parts


def _regular_bytes(root: Path, relative: str, limit: int) -> bytes:
    """Access files layer by layer from an opened directory descriptor.

    Links and special files are rejected, and bounded reads prevent a corrupted release member from
    exhausting process memory.
    """
    parts = _relative_parts(relative)
    flags = os.O_RDONLY | os.O_NOFOLLOW
    with ExitStack() as stack:
        directory = os.open(root, flags | os.O_DIRECTORY)
        stack.callback(os.close, directory)
        for part in parts[:-1]:
            directory = os.open(part, flags | os.O_DIRECTORY, dir_fd=directory)
            stack.callback(os.close, directory)
        descriptor = os.open(parts[-1], flags | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(descriptor, "rb") as stream:
            metadata = os.fstat(stream.fileno())
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > limit:
                raise ServerCompileError("COMPILER_FILE_LIMIT")
            data = stream.read(limit + 1)
    if len(data) > limit:
        raise ServerCompileError("COMPILER_FILE_LIMIT")
    return data


def _stage_release(root: Path, work: Path | None, engine: dict[str, Any]) -> bytes:
    """Write SHA-256-verified release members into the private directory item by item.

    The real compiler archive reaches the unpack step only when the full manifest matches.
    """
    seen: set[str] = set()
    remaining = _RELEASE_LIMIT
    archive = b""
    try:
        for file in engine["files"]:
            name = file["path"]
            if name in seen or (name not in _REQUIRED and not _SAFE_VENDOR.fullmatch(name)):
                raise ServerCompileError("UNSAFE_ENGINE_RELEASE")
            seen.add(name)
            content = _regular_bytes(root, name, remaining)
            if (
                len(content) != file["sizeBytes"]
                or hashlib.sha256(content).hexdigest() != file["sha256"]
            ):
                raise ServerCompileError("ENGINE_RELEASE_HASH_MISMATCH")
            remaining -= len(content)
            if work is not None:
                destination = work / name
                destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                destination.write_bytes(content)
            if name == "engine/compiler.tgz":
                archive = content
    except OSError as error:
        raise ServerCompileError("ENGINE_RELEASE_UNAVAILABLE") from error
    if not _REQUIRED <= seen or not archive:
        raise ServerCompileError("INCOMPLETE_ENGINE_RELEASE")
    return archive


@lru_cache(maxsize=64)
def _verified_release(
    root: Path, inventory: bytes, _file_identities: tuple[tuple[int, ...], ...]
) -> bool:
    """Reverify all release bytes when file identity or the approved inventory changes.

    Validation conclusions can be reused between consecutive polls when files are unchanged.
    """
    _stage_release(root, None, json.loads(inventory))
    return True


def _resolve_path(path: Path) -> Path:
    """Make missing files and symlink loops during rotation return OS errors.

    The caller can group them into the same release-or-tool-unavailable branch.
    """
    return Path(os.path.realpath(path, strict=True))


def local_release_available(settings: Settings, engine: dict[str, Any]) -> bool:
    """Use bounded reads and digest checks from the compilation stage to confirm the full release is present.

    Compilation also reverifies the bytes actually copied.
    """
    try:
        root = _resolve_path(configured_release_path(settings, engine["engineVersion"]))
        identities = []
        for member in engine["files"]:
            stat_result = root.joinpath(*_relative_parts(member["path"])).stat()
            identities.append(
                (
                    stat_result.st_dev,
                    stat_result.st_ino,
                    stat_result.st_size,
                    stat_result.st_ctime_ns,
                )
            )
        return _verified_release(root, canonical_bytes(engine), tuple(identities))
    except (OSError, ServerCompileError):
        return False


def _extract_compiler(work: Path) -> None:
    """Manually write only regular files and directories inside the verified archive.

    Permissions, ownership, links, and other filesystem state attached to the archive are discarded.
    """
    archive = work / "engine" / "compiler.tgz"
    destination = work / "engine" / "compiler"
    destination.mkdir(mode=0o700)
    seen: set[str] = set()
    remaining = _RELEASE_LIMIT
    try:
        with tarfile.open(archive, "r|gz") as entries:
            for entry in entries:
                name = entry.name
                parts = _relative_parts(name)
                if (
                    name in seen
                    or len(seen) >= 10_000
                    or parts[0] not in {"src", "LICENSE", "package.json"}
                    or not (entry.isdir() or entry.isreg())
                    or not 0 <= entry.size <= remaining
                ):
                    raise ServerCompileError("UNSAFE_ENGINE_ARCHIVE")
                seen.add(name)
                remaining -= entry.size
                path = destination.joinpath(*parts)
                if entry.isdir():
                    path.mkdir(parents=True, exist_ok=True, mode=0o700)
                    continue
                source = entries.extractfile(entry)
                if source is None:
                    raise ServerCompileError("UNSAFE_ENGINE_ARCHIVE")
                with source:
                    content = source.read()
                if len(content) != entry.size:
                    raise ServerCompileError("UNSAFE_ENGINE_ARCHIVE")
                path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with path.open("xb") as opened:
                    opened.write(content)
    except (tarfile.TarError, OSError, EOFError) as error:
        raise ServerCompileError("UNSAFE_ENGINE_ARCHIVE") from error
    if not {"src/index.ts", "package.json"} <= seen:
        raise ServerCompileError("INCOMPLETE_ENGINE_RELEASE")


def _verify_lock(work: Path, engine: dict[str, Any]) -> None:
    """Before install, check that root dependencies and frozen entries reference only verified vendor archives.

    Offline install must not read local dependencies outside the working directory.
    """
    package = json.loads(_regular_bytes(work, "package.json", _RESULT_LIMIT))
    lock = json.loads(_regular_bytes(work, "package-lock.json", _RESULT_LIMIT))
    available = {
        "file:" + item["path"] for item in engine["files"] if _SAFE_VENDOR.fullmatch(item["path"])
    }
    if not isinstance(package, dict) or not isinstance(lock, dict):
        raise ServerCompileError("UNSAFE_ENGINE_LOCK")
    locked = lock.get("packages")
    direct = package.get("dependencies")
    if lock.get("lockfileVersion") != 3:
        raise ServerCompileError("UNSAFE_ENGINE_LOCK")
    if (
        not isinstance(direct, dict)
        or not isinstance(locked, dict)
        or not isinstance(locked.get(""), dict)
        or any(key not in {"name", "version", "type", "private", "dependencies"} for key in package)
        or any(not isinstance(ref, str) or ref not in available for ref in direct.values())
    ):
        raise ServerCompileError("UNSAFE_ENGINE_LOCK")
    for name, item in locked.items():
        if not name:
            continue
        if (
            not name.startswith("node_modules/")
            or not isinstance(item, dict)
            or not isinstance(item.get("resolved"), str)
            or item["resolved"] not in available
        ):
            raise ServerCompileError("UNSAFE_ENGINE_LOCK")
        if (
            not isinstance(item.get("integrity"), str)
            or not item["integrity"].startswith("sha512-")
            or any(
                item.get(flag)
                for flag in ("link", "hasInstallScript", "dev", "optional", "inBundle")
            )
        ):
            raise ServerCompileError("UNSAFE_ENGINE_LOCK")


def _absolute_path(value: str | None) -> Path:
    """Worker processes must receive explicit absolute paths.

    The startup directory, user environment, and system search path must not affect the compilation
    tool or release identity actually used.
    """
    if value is None or not Path(value).is_absolute():
        raise ServerCompileError("SERVER_COMPILER_NOT_CONFIGURED")
    return Path(value)


def configured_release_path(settings: Settings, engine_version: str) -> Path:
    """Choose the explicitly configured directory from the job's frozen version in the approved manifest.

    A single-version directory is only a fallback for the current engine version.
    """
    chosen = settings.server_compiler_release_dirs.get(engine_version)
    if chosen is None and engine_version == settings.validation_engine_version:
        chosen = settings.server_compiler_release_dir
    return _absolute_path(chosen)


def _tools(settings: Settings) -> tuple[Path, Path, Path]:
    """Resolve the operator-specified tool path and check the locked loader package.

    The control service must not accidentally gain compilation capability through a global path.
    """
    try:
        node = _resolve_path(_absolute_path(settings.server_compiler_node_path))
        npm = _resolve_path(_absolute_path(settings.server_compiler_npm_cli_path))
        tsx = _resolve_path(_absolute_path(settings.server_compiler_tsx_path))
        manifest = json.loads(_regular_bytes(tsx.parent.parent, "package.json", 64 * 1024))
    except (OSError, ValueError) as error:
        raise ServerCompileError("SERVER_COMPILER_TOOL_UNAVAILABLE") from error
    if not (
        node.is_file()
        and npm.is_file()
        and os.access(npm, os.R_OK)
        and npm.name == "npm-cli.js"
        and tsx.is_file()
        and os.access(tsx, os.R_OK)
        and tsx.name == "loader.mjs"
        and isinstance(manifest, dict)
        and manifest.get("name") == "tsx"
        and manifest.get("version") == _TSX_VERSION
    ):
        raise ServerCompileError("SERVER_COMPILER_TOOL_UNAVAILABLE")
    return node, npm, tsx


async def _run(
    argv: list[str], cwd: Path, env: dict[str, str], failure: str, *, capture: bool = False
) -> bytes:
    """Start an independent process group and limit actual run time.

    On timeout or cancellation, reclaim the compilation child process; ordinary child output never
    enters the API or logs.
    """
    try:
        process = await asyncio.create_subprocess_exec(
            *argv,
            cwd=cwd,
            env=env,
            start_new_session=True,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE if capture else asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError as error:
        raise ServerCompileError(failure) from error
    try:
        output, _ = await asyncio.wait_for(process.communicate(), timeout=45)
    except (TimeoutError, asyncio.CancelledError) as error:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        await process.wait()
        if isinstance(error, asyncio.CancelledError):
            raise
        raise ServerCompileError(failure) from error
    if process.returncode != 0:
        raise ServerCompileError(failure)
    return output or b""


def _collect_output(work: Path, archive: bytes) -> tuple[bytes, dict[str, bytes]]:
    """Return only actual compilation bytes declared by the descriptor and matching the digest.

    Structured diagnostics in failed results must pass the shared contract before leaving the
    isolated directory.
    """
    output = work / "compiled"
    if (work / "diagnostics.json").exists():
        diagnostics = json.loads(_regular_bytes(work, "diagnostics.json", _RESULT_LIMIT))
        if (
            isinstance(diagnostics, list)
            and 0 < len(diagnostics) <= 100
            and all(not validate_schema("CompilerDiagnosticV1", issue) for issue in diagnostics)
        ):
            code = diagnostics[0]["code"]
            if _CODE.fullmatch(code):
                raise ServerCompileError(code, diagnostics)
        raise ServerCompileError("COMPILATION_FAILED")
    bundle = _regular_bytes(output, "bundle.json", _RESULT_LIMIT)
    descriptor = json.loads(bundle)
    if validate_schema("CompiledAssetBundle", descriptor) or canonical_bytes(descriptor) != bundle:
        raise ServerCompileError("INVALID_COMPILED_BUNDLE")
    files = {"engine/compiler.tgz": archive}
    remaining = _RELEASE_LIMIT - len(archive)
    for entry in descriptor["files"]:
        path = entry["path"]
        if path in files or path == "bundle.json":
            raise ServerCompileError("INVALID_COMPILED_BUNDLE")
        content = _regular_bytes(output, path, remaining)
        if (
            len(content) != entry["sizeBytes"]
            or hashlib.sha256(content).hexdigest() != entry["sha256"]
        ):
            raise ServerCompileError("INVALID_COMPILED_BUNDLE")
        files[path] = content
        remaining -= len(content)
    return bundle, files


def _prepare_workspace(
    work: Path, settings: Settings, engine: dict[str, Any], snapshot: dict[str, Any]
) -> bytes:
    """Verify the release and dependency locks in the caller's private directory.

    After expanding verified archives, write the frozen snapshot, release manifest, and compilation
    entry.
    """
    if snapshot.get("engineVersion") != engine.get("engineVersion"):
        raise ServerCompileError("ENGINE_NOT_APPROVED")
    try:
        root = _resolve_path(configured_release_path(settings, engine["engineVersion"]))
    except OSError as error:
        raise ServerCompileError("ENGINE_RELEASE_UNAVAILABLE") from error
    archive = _stage_release(root, work, engine)
    _verify_lock(work, engine)
    _extract_compiler(work)
    frozen = canonical_bytes(snapshot)
    if len(frozen) > _SNAPSHOT_LIMIT:
        raise ServerCompileError("SNAPSHOT_TOO_LARGE")
    (work / "snapshot.json").write_bytes(frozen)
    (work / "release.json").write_bytes(canonical_bytes(engine))
    bridge = resources.files("srv.execution").joinpath("server_compile_entry.mjs")
    (work / "compile.mjs").write_bytes(bridge.read_bytes())
    return archive


async def _workspace_io[T](operation: Callable[[], T]) -> T:
    """Run archive reads and writes in a thread without blocking the service event loop.

    Cancellation waits for the thread to exit, preventing reads/writes from interleaving with private
    directory reclamation.
    """
    task = asyncio.create_task(asyncio.to_thread(operation))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.gather(task, return_exceptions=True)
        raise


async def compile_snapshot(
    settings: Settings, engine: dict[str, Any], snapshot: dict[str, Any], *, connected: bool
) -> tuple[bytes, dict[str, bytes]]:
    """Run static analysis and deterministic compilation on the approved engine.

    Artifacts come only from the local tool subprocess inside this private working directory.
    """
    try:
        with TemporaryDirectory(prefix="veriq-server-compiler-") as directory:
            work = Path(directory)
            archive = await _workspace_io(
                lambda: _prepare_workspace(work, settings, engine, snapshot)
            )
            await _execute_tools(work, settings, connected)
            return await _workspace_io(lambda: _collect_output(work, archive))
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise ServerCompileError("COMPILATION_FAILED") from error


async def _check_node_version(node: Path, work: Path, env: dict[str, str]) -> None:
    """Actually start the configured Node and check the stable major version.

    Idle probing and compilation execution use the same version and exit-code rules.
    """
    version = await _run(
        [str(node), "--version"], work, env, "SERVER_COMPILER_NODE_REQUIRED", capture=True
    )
    if not re.fullmatch(rb"v24\.\d+\.\d+\n?", version):
        raise ServerCompileError("SERVER_COMPILER_NODE_REQUIRED")


async def compiler_tools_ready(settings: Settings) -> bool:
    """Check tool files in a worker thread and run a two-second Node version probe in a clean environment.

    A slow mount occupies only this sampling round.
    """
    try:
        node, _, _ = await asyncio.to_thread(_tools, settings)
        async with asyncio.timeout(2):
            await _check_node_version(node, Path("/"), {})
    except (ServerCompileError, TimeoutError, OSError):
        return False
    return True


async def _execute_tools(work: Path, settings: Settings, connected: bool) -> None:
    """Check the operator-specified Node version.

    Complete offline dependency install and static compilation in isolation; commands never access
    another process's configuration or cache.
    """
    node, npm, tsx = await asyncio.to_thread(_tools, settings)
    (work / "user.npmrc").touch(mode=0o600)
    (work / "global.npmrc").touch(mode=0o600)
    # Build command input from an empty environment; server databases, keys, Node injection options,
    # or system npm user configuration must not pass to the child process.
    env = {"PATH": f"{node.parent}:/usr/bin:/bin", "HOME": str(work), "TMPDIR": str(work)}
    await _check_node_version(node, work, env)
    # Dependencies in the release all use audited local archives; install does not access a
    # registry, process lifecycle scripts, or share a cache.
    await _run(
        [
            str(node),
            str(npm),
            "ci",
            "--offline",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--update-notifier=false",
            "--userconfig",
            str(work / "user.npmrc"),
            "--globalconfig",
            str(work / "global.npmrc"),
            "--cache",
            str(work / "npm-cache"),
        ],
        work,
        env,
        "SERVER_COMPILER_INSTALL_FAILED",
    )
    argv = [str(node), "--import", tsx.as_uri(), str(work / "compile.mjs")]
    if connected:
        argv.append("--connected")
    await _run(argv, work, env, "SERVER_COMPILER_EXECUTION_FAILED")
