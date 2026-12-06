"""Run release phases in order, binding every phase to the same source and lock-file identity.

The orchestrator executes frontend check build, full staging, server check tests, wheel, clean install, and atomic
output in order; failure evidence stays in work, and the success pointer switches last. Emergency skipping affects only
dynamic tests, not type, format, comment, or package-integrity gates. The exclusive build lock covers all shared staging
files, and cancellation cannot produce a successful release.json. A normal release requires actual verification on
Ubuntu24.04 x64 and Python3.12. Container images have a separate pipeline, and host verification cannot be written as
image proof.
"""

import argparse
import collections.abc
from dataclasses import dataclass
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import time
from typing import Any, cast
import uuid
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# When executed directly or loaded from a test file, release components depend on fixed source directories and must be
# imported after the search paths above are initialized.
# pylint: disable=wrong-import-position
from stage_web import stage_web
from stage_examples import stage_examples
from verify_wheel import verify_wheel, clean_install
from wheelhouse import wheel_build_args, wheelhouse
from npm_sbom import npm_sbom
from release_admission import EMERGENCY_STATUS, NORMAL_STATUS, read_admitted_manifest
from release_processes import ReleaseProcesses, RunProcess, process_scope
from srv.release_support import safe_path

# Restore the import-position check; the temporary source search paths serve only the release components above, and
# later imports still follow normal repository rules.
# pylint: enable=wrong-import-position


@dataclass(frozen=True)
class BuildOptions:
    """State whether dynamic tests are skipped, the reason, and the new engine version for one build.

    The root comes from the entry point, not an arbitrary cleanup target, and callers cannot disable static,
    package-integrity, or target-platform validation through options. Defaults represent a normal complete release. The
    engine version is independent of the product version, and old inventories are not automatically promoted during a
    build.
    """

    root: Path
    skip_tests: bool = False
    reason: str | None = None
    engine_version: str = "1.0.0"


ReleaseManifest = dict[str, Any]


def source_binding(root: Path, run_process: RunProcess = subprocess.run) -> dict[str, str]:
    """Record exact hashes of all version-controlled source and new non-ignored files for later comparison.

    The map is reread and compared at build end; generated artifacts and private evidence do not enter the Git file set,
    while lock files explicitly participate in the same identity check. Byte identity is stricter than a commit alone
    and can detect a dirty working tree or edits during the run. A normal release still separately requires a clean
    working tree; candidate verification can use this map independently.
    """
    names = run_process(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=root,
        text=True,
        check=True,
        stdout=subprocess.PIPE,
    ).stdout.splitlines()
    return {
        name: sha256((root / name).read_bytes()).hexdigest()
        for name in sorted(set(names))
        if (root / name).is_file() and not name.startswith(".superpowers/")
    }


def publish(candidate: Path, output: Path, *, emergency: bool = False) -> None:
    """Move a verified candidate to an immutable directory and atomically switch the server symlink.

    The move happens only after verification status and digest manifest exist; any pre-check failure preserves the old
    pointer, and an existing ordinary directory is not recursively cleaned or silently overwritten. The version
    directory and pointer are on the same filesystem, and os.replace provides a single switch. Old versions remain for
    operational review and rollback, and the builder does not delete historical releases automatically. Check
    sha256sums before publishing. Emergency releases enter a separate subdirectory and keep an immutable version without
    reading or replacing the normal pointer.
    """
    safe_path(candidate)
    manifest = read_admitted_manifest(candidate / "release.json", emergency=emergency)
    listed = set()
    for line in (candidate / "sha256sums").read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ", 1)
        if name in listed:
            raise ValueError("Duplicate release checksum entry")
        listed.add(name)
        path = candidate / name
        safe_path(path)
        if (
            not path.resolve().is_relative_to(candidate.resolve())
            or sha256(path.read_bytes()).hexdigest() != digest
        ):
            raise ValueError("Release checksum mismatch")
    actual = {
        path.relative_to(candidate).as_posix()
        for path in candidate.rglob("*")
        if path.is_file() and path.name != "sha256sums"
    }
    if actual != listed:
        raise ValueError("Release checksum closure mismatch")
    channel = output / "emergency" if emergency else output
    safe_path(channel)
    channel.mkdir(parents=True, exist_ok=True)
    current = output / "server"
    if not emergency and current.exists() and not current.is_symlink():
        raise ValueError("Existing output/server must be migrated explicitly")
    destination = channel / ("server-" + manifest["buildId"])
    if destination.exists() or destination.is_symlink():
        raise ValueError("Immutable release destination already exists")
    candidate.rename(destination)
    if not emergency:
        pointer = output / (".server-" + uuid.uuid4().hex)
        try:
            pointer.symlink_to(destination.name, target_is_directory=True)
            os.replace(pointer, current)
        finally:
            pointer.unlink(missing_ok=True)
    fd = os.open(channel, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _phase_environment(
    root: Path, name: str, inherited: collections.abc.Mapping[str, str]
) -> dict[str, str]:
    """
    Remove the implicit working directory for module-mode Pylint and pass the repository root explicitly.

    This resolves cross-directory namespaces while preserving the caller's non-empty search entries. Other phases keep
    the inherited Python search path, and all phases' type-checking paths retain their original order.
    """
    environment = {
        **inherited,
        "MYPYPATH": os.pathsep.join([str(root), str(root / "scripts")]),
    }
    if name == "pylint":
        paths = environment.get("PYTHONPATH", "").split(os.pathsep)
        environment["PYTHONPATH"] = os.pathsep.join([str(root), *filter(None, paths)])
    return environment


def _release_tool_versions(run_process: RunProcess) -> dict[str, str]:
    """Probe actual tool versions, accept stable Node 24 patches, and verify pinned pnpm and uv."""
    versions: dict[str, str] = {}
    for tool, expected in (("node", ""), ("pnpm", "11.25.0"), ("uv", "uv 0.13.5")):
        actual = run_process(
            [tool, "--version"], text=True, check=True, stdout=subprocess.PIPE
        ).stdout.strip()
        compatible = (
            re.fullmatch(r"v24\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})", actual) is not None
            if tool == "node"
            else actual.startswith(expected)
        )
        if not compatible:
            raise ValueError(f"Unsupported release tool version: {tool}")
        versions[tool] = actual
    return versions


def _clean_commit(root: Path, run_process: RunProcess) -> str:
    """Read the release's Git commit and stop before dependencies when the tree has changes.

    Staged, unstaged, and non-ignored untracked changes all block the build.
    """
    head = run_process(
        ["git", "rev-parse", "HEAD"],
        cwd=root,
        text=True,
        check=True,
        stdout=subprocess.PIPE,
    )
    status = run_process(
        ["git", "status", "--porcelain", "--untracked-files=normal"],
        cwd=root,
        check=True,
        stdout=subprocess.PIPE,
    )
    if status.stdout.strip():
        raise ValueError("Normal release requires a clean committed source tree")
    return cast(str, head.stdout).strip()


def _run_static_checks(
    command: collections.abc.Callable[[str, list[str]], None], run: Path
) -> None:
    """Run syntax, type, style, and comment gates in order and abort on the first failure.

    Every static check for the current candidate preserves its command and result.
    """
    command("types", ["pnpm", "check"])
    command("lint", ["pnpm", "lint"])
    command("format", ["pnpm", "format:check"])
    command(
        "pylint",
        [
            sys.executable,
            "-m",
            "pylint",
            "--rcfile",
            "srv/pylintrc",
            "srv",
            "scripts",
            "tests",
        ],
    )
    command(
        "black",
        [
            sys.executable,
            "-m",
            "black",
            "--config",
            "srv/pyproject.toml",
            "--check",
            "srv",
            "scripts",
            "tests",
        ],
    )
    command(
        "ruff",
        [sys.executable, "-m", "ruff", "check", "srv", "scripts", "tests"],
    )
    command(
        "ruff-format",
        [
            sys.executable,
            "-m",
            "ruff",
            "format",
            "--config",
            "srv/pyproject.toml",
            "--check",
            "srv",
            "scripts",
            "tests",
        ],
    )
    command(
        "mypy",
        [
            sys.executable,
            "-m",
            "mypy",
            "--config-file",
            "srv/pyproject.toml",
            "srv",
        ],
    )
    command(
        "build-types",
        [
            sys.executable,
            "-m",
            "mypy",
            "--config-file",
            "srv/pyproject.toml",
            "scripts",
            "srv/hatch_build.py",
            "srv/release_support.py",
        ],
    )
    command(
        "engine-types",
        [
            "pnpm",
            "--filter",
            "@veriq/contracts",
            "exec",
            "tsc",
            "--noEmit",
            "--project",
            "../../scripts/tsconfig.json",
        ],
    )
    command(
        "comments",
        [
            sys.executable,
            "scripts/comment_audit.py",
            "--output",
            str(run / "comment-audit.json"),
        ],
    )


def _run_required_tests(
    command: collections.abc.Callable[[str, list[str]], None], run: Path
) -> None:
    """Run real-environment suites under the same database lock with complete Python acceptance and coverage."""
    command(
        "test-conditions",
        [
            "flock",
            "/tmp/veriq-t12-db.lock",
            sys.executable,
            "scripts/test_conditions.py",
        ],
    )
    command(
        "python-tests",
        [
            "flock",
            "/tmp/veriq-t12-db.lock",
            sys.executable,
            "-m",
            "pytest",
            "-c",
            "srv/pyproject.toml",
            "srv/tests",
            "tests/acceptance",
            "--cov=srv",
            "--cov-fail-under=75",
            "--junitxml=" + str(run / "python-junit.xml"),
        ],
    )
    if any(
        int(suite.get("skipped", "0"))
        for suite in ET.parse(run / "python-junit.xml").iter("testsuite")
    ):
        raise ValueError("Default release tests must not be skipped")
    command("contracts-tests", ["pnpm", "--filter", "@veriq/contracts", "test"])
    command(
        "compiler-tests",
        ["pnpm", "--filter", "@veriq/compiler", "test:coverage"],
    )
    command(
        "sdk-tests",
        [
            "flock",
            "/tmp/veriq-t12-db.lock",
            "pnpm",
            "--filter",
            "@veriq/runner-sdk",
            "test:coverage",
        ],
    )
    command(
        "runtime-tests",
        [
            "flock",
            "/tmp/veriq-t12-db.lock",
            "pnpm",
            "--filter",
            "@veriq/runtime",
            "test:linux",
        ],
    )
    command(
        "web-tests",
        [
            "flock",
            "/tmp/veriq-t12-db.lock",
            "pnpm",
            "--filter",
            "@veriq/web",
            "test:e2e",
        ],
    )


@dataclass
class _ReleaseBuild:
    """Keep the versioned paths and process supervisor together throughout a single locked build."""

    root: Path
    run: Path
    options: BuildOptions
    managed: ReleaseProcesses

    def command_recorder(self) -> collections.abc.Callable[[str, list[str]], None]:
        """Record exit status and timing even when the supervised command is interrupted."""
        records = []

        def command(name: str, argv: list[str]) -> None:
            """Save a separate log and timing per command and stop subsequent steps on failure.

            The handler does not catch and ignore CalledProcessError or turn an unmet test condition into success.
            argv is an array and never goes through shell interpolation. Records contain only public command
            arguments and never read secret environment values.
            """
            started = time.time()
            result_code = None
            with (self.run / f"{name}.log").open("w", encoding="utf-8") as log:
                try:
                    result_code = self.managed.run(
                        argv,
                        cwd=self.root,
                        stdout=log,
                        stderr=subprocess.STDOUT,
                        env=_phase_environment(self.root, name, os.environ),
                    ).returncode
                finally:
                    if result_code is None and self.managed.records:
                        result_code = self.managed.records[-1]["exitCode"]
                    records.append(
                        {
                            "name": name,
                            "argv": argv,
                            "cwd": str(self.root),
                            "started": started,
                            "finished": time.time(),
                            "exitCode": result_code,
                            "cancelled": self.managed.cancel_signal is not None,
                            "signal": self.managed.cancel_signal,
                        }
                    )
                    (self.run / "commands.json").write_text(
                        json.dumps(records, indent=2) + "\n", encoding="utf-8"
                    )
            if result_code:
                raise RuntimeError(
                    f"Release phase failed: {name}; see {self.run / (name + '.log')}"
                )

        return command

    def prepare(
        self, identifier: str, command: collections.abc.Callable[[str, list[str]], None]
    ) -> dict[str, Any]:
        """Verify the source and tools, prepare the frontend, and run all configured release gates."""
        root, run, managed = self.root, self.run, self.managed
        if sys.version_info[:2] != (3, 12) or platform.machine() != "x86_64":
            raise ValueError("Release requires Python 3.12 and Linux x64")
        tool_versions = _release_tool_versions(managed.run)
        (run / "tool-versions.json").write_text(
            json.dumps(tool_versions, indent=2) + "\n", encoding="utf-8"
        )
        commit = _clean_commit(root, managed.run)
        binding = source_binding(root, managed.run)
        (run / "source-binding.json").write_text(
            json.dumps(binding, sort_keys=True, indent=2) + "\n", encoding="utf-8"
        )
        command("pnpm-install", ["pnpm", "install", "--frozen-lockfile"])
        command("web-check", ["pnpm", "--filter", "@veriq/web", "check"])
        command("web-build", ["pnpm", "--filter", "@veriq/web", "build"])
        info = stage_web(root, commit, identifier)
        examples = stage_examples(root, run / "examples-source-inventory.json")
        command(
            "python-sync",
            ["uv", "sync", "--project", "srv", "--frozen", "--all-groups"],
        )
        _run_static_checks(command, run)
        if not self.options.skip_tests:
            _run_required_tests(command, run)

        return {
            "tools": tool_versions,
            "commit": commit,
            "binding": binding,
            "info": info,
            "examples": examples,
        }

    def build_engine(self, command: collections.abc.Callable[[str, list[str]], None]) -> Path:
        """Build the frozen engine inventory before packaging the service wheel."""
        root, run, options = self.root, self.run, self.options
        engine = run / "engine"
        command(
            "engine",
            [
                "pnpm",
                "--filter",
                "@veriq/contracts",
                "exec",
                "tsx",
                "../../scripts/build_engine.mts",
                options.engine_version,
                str(engine),
            ],
        )
        destination = root / "srv/release/engine-inventory.json"
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(engine / "inventory.json", destination)

        return engine

    def build_wheel(
        self, command: collections.abc.Callable[[str, list[str]], None]
    ) -> tuple[Path, dict[str, Any]]:
        """Build one server wheel and verify both its locked dependencies and its clean installation."""
        work, root, run, managed = self.run.parent, self.root, self.run, self.managed
        wheel_output = work / "server-wheel"
        safe_path(wheel_output)
        wheel_output.mkdir(exist_ok=True)
        for previous in wheel_output.glob("*.whl"):
            safe_path(previous)
            previous.unlink()
        command(
            "wheel",
            [
                "uv",
                "run",
                "--project",
                "srv",
                "--frozen",
                "--all-groups",
                "python",
                *wheel_build_args("work/server-wheel"),
            ],
        )
        wheels = list((work / "server-wheel").glob("*.whl"))
        if len(wheels) != 1:
            raise ValueError("Wheel output must contain exactly one artifact")
        wheel = wheels[0]
        verified = verify_wheel(wheel)
        house = run / "wheelhouse"
        locked_wheels = wheelhouse(root, house, managed.run)
        installed = clean_install(wheel, house, run / "installation", managed.run)

        return wheel, {"wheel": verified, "wheelhouse": locked_wheels, "installation": installed}

    def stage_candidate(self, wheel: Path, engine: Path) -> tuple[Path, dict[str, Any]]:
        """Copy verified installation artifacts, licenses and evidence into the exclusive release directory."""
        root, run, managed = self.root, self.run, self.managed
        house = run / "wheelhouse"
        candidate = run / "candidate"
        candidate.mkdir()
        shutil.copy2(wheel, candidate / wheel.name)
        shutil.copytree(root / "deploy", candidate / "deploy")
        shutil.copy2(root / "scripts/release_admission.py", candidate / "deploy")
        shutil.copytree(house, candidate / "wheelhouse")
        shutil.copytree(engine, candidate / "engine")
        shutil.copy2(root / "THIRD_PARTY_NOTICES.md", candidate / "NOTICE")
        shutil.copy2(run / "installation/server-sbom.json", candidate / "SBOM.json")
        npm_metadata = npm_sbom(root, candidate / "frontend", managed.run)
        shutil.copytree(run / "installation", candidate / "evidence/installation")
        for name in (
            "source-binding.json",
            "commands.json",
            "tool-versions.json",
            "examples-source-inventory.json",
        ):
            shutil.copy2(run / name, candidate / "evidence" / name)
        shutil.copy2(
            root / "srv/static/dist/static-manifest.json",
            candidate / "static-manifest.json",
        )

        return candidate, npm_metadata

    def assemble(self, identifier: str) -> ReleaseManifest:
        """Preserve candidate identity across the verified build, installation and publication phases."""
        command = self.command_recorder()
        prepared = self.prepare(identifier, command)
        engine = self.build_engine(command)
        wheel, package = self.build_wheel(command)
        if (
            platform.freedesktop_os_release().get("ID") != "ubuntu"
            or platform.freedesktop_os_release().get("VERSION_ID") != "24.04"
        ):
            raise ValueError(
                "Ubuntu 24.04 target acceptance must run on the target OS; host candidate is not a release"
            )
        if source_binding(self.root, self.managed.run) != prepared["binding"]:
            raise ValueError("Source changed during release")
        candidate, npm_metadata = self.stage_candidate(wheel, engine)
        engine_metadata = json.loads((engine / "inventory.json").read_bytes())["engines"][0]
        manifest = {
            "status": EMERGENCY_STATUS if self.options.skip_tests else NORMAL_STATUS,
            "version": prepared["info"]["version"],
            "buildId": identifier,
            "commit": prepared["commit"],
            "tools": prepared["tools"],
            "staticManifestHash": prepared["info"]["staticManifestHash"],
            "testsSkipped": self.options.skip_tests,
            "skipReason": self.options.reason if self.options.skip_tests else None,
            "engineVersion": self.options.engine_version,
            "compilerVersion": engine_metadata["compilerVersion"],
            "runnerSdkVersion": engine_metadata["runnerSdkVersion"],
            "engineInventorySha256": sha256((engine / "inventory.json").read_bytes()).hexdigest(),
            "locks": {
                name: prepared["binding"][name] for name in ("pnpm-lock.yaml", "srv/uv.lock")
            },
            "frontendSbom": npm_metadata,
            "sourceBindingSha256": sha256(
                (self.run / "source-binding.json").read_bytes()
            ).hexdigest(),
            "exampleSources": prepared["examples"],
            **package,
        }

        self.publish_archive(candidate, manifest)
        return manifest

    def publish_archive(self, candidate: Path, manifest: ReleaseManifest) -> None:
        """Write the release inventory and both archive digests before switching the output directory."""
        (candidate / "release.json").write_text(
            json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
        )

        def checksums() -> str:
            """Hash all candidate files and record relative paths, then add the archive's own digest outside it.

            Only the manifest itself is excluded to avoid circular hashing, while deployment scripts, licenses, and
            wheelhouse files are covered individually. The inner manifest serves post-extraction offline
            installation checks. The outer manifest additionally binds the final compressed archive bytes.
            """
            return "".join(
                f"{sha256(path.read_bytes()).hexdigest()}  {path.relative_to(candidate).as_posix()}\n"
                for path in sorted(candidate.rglob("*"))
                if path.is_file() and path.name != "sha256sums"
            )

        (candidate / "sha256sums").write_text(checksums(), encoding="utf-8")
        channel_suffix = "-emergency" if self.options.skip_tests else ""
        archive_name = f"veriq-server-{manifest['version']}-linux-x64{channel_suffix}.tar.gz"
        with tarfile.open(candidate / archive_name, "w:gz") as archive:
            for path in sorted(candidate.iterdir()):
                if not path.name.endswith(".tar.gz"):
                    archive.add(path, arcname=path.name)
        (candidate / "sha256sums").write_text(checksums(), encoding="utf-8")
        publish(candidate, self.root / "output", emergency=self.options.skip_tests)


def build_release(options: BuildOptions) -> ReleaseManifest:
    """Run real tools and default complete tests under the exclusive build lock and publish only after all checks.

    Commands, start/end times, and exit results are saved per phase. Publishing requires complete package verification,
    offline startup, source recheck, and target ABI acceptance to all succeed. Subprocesses inherit explicit test
    configuration, but logs never print environment variables. Database-related tests are serialized by the same flock
    to prevent fixtures from clearing each other's databases. SDK keeps its original two workers and timeout and is not
    configured to retry until passing. Default builds fail when test configuration or a browser is missing. All
    test-skip status is written to release, and regular CI still explicitly rejects emergency packages.
    """
    root = options.root.resolve()
    if options.skip_tests and not (options.reason and options.reason.strip()):
        raise ValueError("--skip-tests requires --reason")
    work = root / "work"
    safe_path(work)
    work.mkdir(exist_ok=True)
    fd = os.open(work / "build.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if (work / "build-unsafe.json").exists():
            raise ValueError("Build state quarantined after unconfirmed descendant shutdown")
        identifier = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-" + uuid.uuid4().hex[:12]
        run = work / ("release-" + identifier)
        run.mkdir()
        with process_scope(run, lock.fileno()) as managed:
            candidate = _ReleaseBuild(root, run, options, managed)
            return candidate.assemble(identifier)


def main() -> None:
    """Run all gates by default and require a non-empty reason for skip-tests without hidden bypasses.

    with-tests is an explicit alias of the same semantics. The command line offers no hidden option to bypass static or
    target-platform validation. Errors retain logs in work for the operator to read per phase. Normal output is only the
    public release description returned after complete success.
    """
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--with-tests", action="store_true")
    group.add_argument("--skip-tests", action="store_true")
    parser.add_argument("--reason")
    parser.add_argument("--engine-version", default="1.0.0")
    args = parser.parse_args()
    if args.skip_tests and not (args.reason and args.reason.strip()):
        parser.error("--skip-tests requires --reason")
    if args.reason and not args.skip_tests:
        parser.error("--reason requires --skip-tests")
    try:
        print(
            json.dumps(
                build_release(
                    BuildOptions(
                        Path(__file__).resolve().parents[1],
                        args.skip_tests,
                        args.reason,
                        args.engine_version,
                    )
                )
            )
        )
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Release failed: {error}\n")


if __name__ == "__main__":
    main()
