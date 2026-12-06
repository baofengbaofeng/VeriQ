"""Select Linux x64 wheels from frozen dependencies and use the only locked source build for the mysqlclient binary."""

from __future__ import annotations

from hashlib import file_digest
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
import tomllib
from typing import TYPE_CHECKING, Any
import urllib.request

from packaging.requirements import Requirement
from packaging.tags import Tag, sys_tags
from packaging.utils import canonicalize_name, parse_wheel_filename

if TYPE_CHECKING:
    from release_processes import RunProcess

_CONNECTOR = {
    "url": "https://codeload.github.com/mariadb-corporation/mariadb-connector-c/tar.gz/refs/tags/v3.4.8",
    "hash": "sha256:ced7e5063c91fe2bfafd9d63a759490fe53e81df80599a9abad01c570c202f0c",
}
_CONNECTOR_FILENAME = "mariadb-connector-c-3.4.8.tar.gz"
_DRIVER_TAG = Tag("cp312", "cp312", "manylinux_2_36_x86_64")


def wheel_build_args(output: str | Path, source: str | Path = "srv") -> list[str]:
    """Select the wheel build backend and installed build environment for a source directory."""
    return ["-m", "build", "--wheel", "--no-isolation", str(source), "--outdir", str(output)]


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def _requirements(
    root: Path, run_process: RunProcess, group: str | None = None
) -> list[Requirement]:
    """Export build and runtime closures from frozen uv dependency data and keep host-marker matches.

    Only entries matching the current host environment markers remain for later verification.
    """
    scope = ["--only-group", group] if group else ["--no-dev"]
    command = [
        "uv",
        "export",
        "--project",
        "srv",
        "--frozen",
        "--no-emit-project",
        "--format",
        "requirements-txt",
        *scope,
    ]
    exported = run_process(command, cwd=root, text=True, check=True, stdout=subprocess.PIPE).stdout
    requirements = [
        Requirement(line.rstrip(" \\"))
        for line in exported.splitlines()
        if line and not line.startswith(("#", " ", "-"))
    ]
    return [entry for entry in requirements if entry.marker is None or entry.marker.evaluate()]


def _download(item: dict[str, Any], target: Path) -> str:
    """Verify the locked digest, reject links, and replace the target only after a private download passes verification.

    An existing file must match byte for byte before it is reused.
    """
    digest = str(item["hash"]).removeprefix("sha256:")
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("Invalid locked package hash")
    if target.is_symlink() or (target.exists() and not target.is_file()):
        raise ValueError("Invalid locked package destination")
    if target.exists():
        if _digest(target) != digest:
            raise ValueError("Existing wheelhouse hash mismatch")
        return digest
    temporary = target.with_suffix(".partial")
    try:
        with (
            urllib.request.urlopen(item["url"], timeout=60) as response,
            temporary.open("xb") as stream,
        ):
            shutil.copyfileobj(response, stream, length=1024 * 1024)
        if _digest(temporary) != digest:
            raise ValueError("Locked package hash mismatch")
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    return digest


def _wheel_rank(tag: Tag, rank: dict[Tag, int]) -> int:
    match = re.fullmatch(r"manylinux_2_(\d+)_x86_64", tag.platform)
    if tag.platform in {
        "any",
        "manylinux1_x86_64",
        "manylinux2010_x86_64",
        "manylinux2014_x86_64",
    }:
        return rank.get(tag, len(rank))
    if match is not None and int(match[1]) <= 39:
        return rank.get(tag, len(rank))
    return len(rank)


def _locked_wheel(
    requirement: Requirement,
    package: dict[str, Any],
    destination: Path,
    rank: dict[Tag, int],
) -> dict[str, str] | None:
    choices = []
    for item in package.get("wheels", []):
        filename = item["url"].rsplit("/", 1)[1]
        name, version, _, supported = parse_wheel_filename(filename)
        chosen = min((_wheel_rank(tag, rank) for tag in supported), default=len(rank))
        if (
            name == canonicalize_name(requirement.name)
            and version in requirement.specifier
            and chosen < len(rank)
        ):
            choices.append((chosen, filename, item))
    if not choices:
        return None
    _, filename, item = min(choices, key=lambda value: (value[0], value[1]))
    return {
        "name": package["name"],
        "version": package["version"],
        "filename": filename,
        "sha256": _download(item, destination / filename),
    }


def _write_requirements(destination: Path, entries: list[dict[str, str]]) -> None:
    """Record locked versions and verified wheel digests so offline installs verify the release build inputs."""
    (destination / "requirements.txt").write_text(
        "".join(
            f"{item['name']}=={item['version']} --hash=sha256:{item['sha256']}\n"
            for item in entries
        ),
        encoding="utf-8",
    )


def _stage_builder_tools(
    root: Path,
    tools: Path,
    packages: dict[str, Any],
    rank: dict[Tag, int],
    run_process: RunProcess,
) -> None:
    """Stage the compatible locked wheel for every dependency of the offline driver builder."""
    tool_entries = []
    for tool in _requirements(root, run_process, "release-wheel-builder"):
        entry = _locked_wheel(tool, packages[canonicalize_name(tool.name)], tools, rank)
        if entry is None:
            raise ValueError(f"No compatible locked builder wheel: {tool.name}")
        tool_entries.append(entry)
    _write_requirements(tools, tool_entries)


def _compile_driver(
    root: Path, context: Path, destination: Path, version: str, run_process: RunProcess
) -> tuple[Path, str]:
    """Accept only a single driver wheel matching the requested version and platform ABI."""
    built = context.parent / "built"
    run_process(
        [
            "docker",
            "buildx",
            "build",
            "--platform",
            "linux/amd64",
            "--file",
            str(root / "scripts/Dockerfile.mysqlclient"),
            "--output",
            f"type=local,dest={built}",
            str(context),
        ],
        cwd=root,
        check=True,
    )
    outputs = list(built.iterdir())
    if len(outputs) != 1 or outputs[0].is_symlink() or not outputs[0].is_file():
        raise ValueError("Expected exactly one mysqlclient wheel")
    wheel = outputs[0]
    name, built_version, _, tags = parse_wheel_filename(wheel.name)
    if name != "mysqlclient" or str(built_version) != version or _DRIVER_TAG not in tags:
        raise ValueError("Unexpected mysqlclient wheel identity or ABI")
    digest = _digest(wheel)
    target = destination / wheel.name
    if target.is_symlink() or target.exists():
        raise ValueError("mysqlclient wheel destination already exists")
    wheel.replace(target)
    return target, digest


def _build_mysqlclient(
    root: Path,
    destination: Path,
    packages: dict[str, Any],
    rank: dict[Tag, int],
    run_process: RunProcess,
) -> dict[str, str]:
    """Compile the locked source in the fixed Linux container and accept only a repaired wheel with the target ABI."""
    source = packages["mysqlclient"]["sdist"]
    version = packages["mysqlclient"]["version"]
    filename = f"mysqlclient-{version}.tar.gz"
    if source["url"].rsplit("/", 1)[1] != filename:
        raise ValueError("Invalid locked mysqlclient source")
    with TemporaryDirectory(prefix="mysqlclient-", dir=destination.parent) as scratch:
        context = Path(scratch) / "context"
        tools = context / "tools"
        tools.mkdir(parents=True)
        source_digest = _download(source, context / filename)
        connector_digest = _download(_CONNECTOR, context / _CONNECTOR_FILENAME)
        _stage_builder_tools(root, tools, packages, rank, run_process)
        target, digest = _compile_driver(root, context, destination, version, run_process)
    return {
        "name": "mysqlclient",
        "version": version,
        "filename": target.name,
        "sha256": digest,
        "sourceFilename": filename,
        "sourceSha256": source_digest,
        "connectorSha256": connector_digest,
    }


def wheelhouse(
    root: Path, destination: Path, run_process: RunProcess = subprocess.run
) -> list[dict[str, str]]:
    """Use upstream locked wheels first and build only the target Linux mysqlclient that lacks a binary."""
    requirements = _requirements(root, run_process)
    with (root / "srv/uv.lock").open("rb") as lock:
        packages: dict[str, Any] = {
            canonicalize_name(item["name"]): item for item in tomllib.load(lock)["package"]
        }
    rank = {tag: index for index, tag in enumerate(sys_tags())}
    destination.mkdir(parents=True, exist_ok=True)
    selected = []
    for requirement in requirements:
        name = canonicalize_name(requirement.name)
        entry = _locked_wheel(requirement, packages[name], destination, rank)
        if entry is None:
            if name != "mysqlclient" or _DRIVER_TAG not in rank:
                raise ValueError(f"No compatible locked wheel: {requirement.name}")
            if packages[name]["version"] not in requirement.specifier:
                raise ValueError("Invalid locked mysqlclient source")
            entry = _build_mysqlclient(root, destination, packages, rank, run_process)
        selected.append(entry)
    _write_requirements(destination, selected)
    return selected
