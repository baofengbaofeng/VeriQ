"""Release-entry acceptance checks emergency parameters, atomic output, and failure-retention behavior.

It uses the real filesystem rather than simulated successful commands; these tests prevent a candidate with
incomplete checks from gaining a normal release flag, and prevent overwriting valid deployment artifacts.

A full build is expensive, so pipeline end-to-end verification is handled by the real build.sh gate. Here we
independently verify the release safety boundaries that need neither a database nor a browser.
"""

import collections.abc
import fcntl
import importlib.util
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import textwrap
import time
import typing

import pytest

from scripts.build_release import BuildOptions, build_release
from scripts.release_processes import process_scope

ROOT = Path(__file__).resolve().parents[2]


def test_skip_tests_requires_an_auditable_reason() -> None:
    """When the emergency skip parameter has no reason, it must fail before installing dependencies or creating output.

    The error should name reason; this verifies the actual entry point rather than argparse source, preventing a new
    wrapper script from bypassing the parameter constraint.

    This request authorizes no build step to execute. The exit code must be a parameter error; a missing file or
    permission error must not impersonate a pass.

    """
    result = subprocess.run(
        ["bash", str(ROOT / "build.sh"), "--skip-tests"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 2
    assert "--reason" in result.stderr


def test_atomic_publish_preserves_previous_release_on_rejection(tmp_path: Path) -> None:
    """The publisher must reject a candidate without complete verification results and keep old output.

    Only a directory carrying a success flag and consistent digests can switch the atomic pointer; readers see
    the complete version through the same output/server name.

    Real directories and symlinks verify filesystem effects. An unverified candidate must not become successful through
    defaults or missing fields.

    """
    spec = importlib.util.spec_from_file_location(
        "veriq_build_release", ROOT / "scripts/build_release.py"
    )
    assert spec and spec.loader, "Release implementation is missing"
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    output = tmp_path / "output"
    output.mkdir()
    old = output / "previous"
    old.mkdir()
    (old / "release.json").write_text('{"buildId":"old"}')
    (output / "server").symlink_to(old.name, target_is_directory=True)
    candidate = tmp_path / "candidate"
    candidate.mkdir()
    (candidate / "release.json").write_text(json.dumps({"buildId": "new", "status": "FAILED"}))
    try:
        module.publish(candidate, output)
    except ValueError:
        pass
    else:
        raise AssertionError("Unverified release was published")
    assert (output / "server/release.json").read_text() == '{"buildId":"old"}'
    raw = json.dumps({"buildId": "new", "status": "VERIFIED", "testsSkipped": False})
    (candidate / "release.json").write_text(raw)
    (candidate / "sha256sums").write_text("0" * 64 + "  release.json\n")
    with pytest.raises(ValueError, match="checksum"):
        module.publish(candidate, output)
    assert (output / "server/release.json").read_text() == '{"buildId":"old"}'
    (candidate / "sha256sums").write_text(sha256(raw.encode()).hexdigest() + "  release.json\n")
    module.publish(candidate, output)
    assert (output / "server/release.json").read_text() == raw
    assert (old / "release.json").read_text() == '{"buildId":"old"}'


def _assert_unrelated_child_running(pid_file):
    """Confirm the independent control child survived the stage's cancellation."""
    pid = int(pid_file.read_text())
    state = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    assert state.split(") ", 1)[1][0] != "Z"


def _build_cancellation_program(tmp_path, detached, phase):
    """Construct real stage launchers and a child that reports the termination handshake."""
    sandbox = tmp_path / "checkout"
    sandbox.mkdir()
    subprocess.run(["git", "init", "-q", str(sandbox)], check=True)
    (sandbox / ".gitignore").write_text("work/\n")
    subprocess.run(["git", "add", ".gitignore"], cwd=sandbox, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-qm",
            "test",
        ],
        cwd=sandbox,
        check=True,
    )
    tools = tmp_path / "bin"
    tools.mkdir()
    child = tmp_path / "descendant.py"
    child.write_text(
        "import os,signal,time\nfrom pathlib import Path\n"
        f"root=Path({str(tmp_path)!r})\n"
        "def stop(number,frame):\n"
        "    (root/'termination-seen').touch()\n"
        "    while not (root/'allow-exit').exists():\n"
        "        (root/'still-writable').write_text(str(time.monotonic())); time.sleep(0.01)\n"
        "    raise SystemExit(0)\n"
        "signal.signal(signal.SIGTERM,stop)\n"
        # The parent process uses PID-file appearance as a synchronization point, writing a temporary file first and
        # then replacing it atomically, avoiding an empty file being observed and the process wrongly judged unstarted.
        "pid_path = root/'descendant.pid.tmp'\n"
        "pid_path.write_text(str(os.getpid()))\n"
        "pid_path.replace(root/'descendant.pid')\n"
        "while True: time.sleep(0.01)\n"
    )
    tool = (
        f"#!{sys.executable}\nimport os,signal,subprocess,sys,time\nfrom pathlib import Path\n"
        "if '--version' in sys.argv:\n"
        "    print({'pnpm':'11.25.0','node':'v24.22.1','uv':'uv 0.13.5'}[Path(sys.argv[0]).name]);sys.exit()\n"
        f"subprocess.Popen([sys.executable,{str(child)!r}],start_new_session={detached!r})\n"
        "signal.signal(signal.SIGTERM,lambda *_:sys.exit(0))\n"
        "while True: time.sleep(0.01)\n"
    )
    for name in ("pnpm", "node", "uv"):
        (tools / name).write_text(tool)
        (tools / name).chmod(0o700)
    program = (
        "import sys\nfrom pathlib import Path\n"
        f"sys.path.insert(0,{str(ROOT / 'scripts')!r})\n"
        "from build_release import BuildOptions,build_release\n"
        f"build_release(BuildOptions(Path({str(sandbox)!r})))\n"
    )
    if phase != "build":
        calls = {
            "clean-install": (
                "from verify_wheel import clean_install; clean_install(root/'candidate.whl',root/'house',run/'install',"
                "managed.run)"
            ),
            "wheelhouse": "from wheelhouse import wheelhouse; wheelhouse(root,run/'house',managed.run)",
            "npm-sbom": "from npm_sbom import npm_sbom; npm_sbom(root,run/'sbom',managed.run)",
        }
        program = (
            "import sys,fcntl,signal\nfrom pathlib import Path\n"
            f"sys.path.insert(0,{str(ROOT / 'scripts')!r})\n"
            "from release_processes import process_scope\n"
            f"root=Path({str(sandbox)!r}); run=root/'work/release-test'; run.mkdir(parents=True)\n"
            "with (root/'work/build.lock').open('w') as lock:\n"
            "    fcntl.flock(lock,fcntl.LOCK_EX)\n"
            "    with process_scope(run,lock.fileno()) as managed:\n"
            f"        {calls[phase]}\n"
        )

    program = (
        "import subprocess,sys\nfrom pathlib import Path\n"
        "unrelated=subprocess.Popen([sys.executable,'-c','import signal; signal.pause()'])\n"
        f"Path({str(tmp_path / 'unrelated.pid')!r}).write_text(str(unrelated.pid))\n"
        "try:\n"
        + textwrap.indent(program, "    ")
        + "finally:\n    unrelated.terminate(); unrelated.wait()\n"
    )
    return sandbox, tools, program


@pytest.mark.parametrize("signum", [15, 2], ids=["TERM", "INT"])
@pytest.mark.parametrize("phase", ["build", "clean-install", "wheelhouse", "npm-sbom"])
@pytest.mark.parametrize("detached", [False, True], ids=["same-group", "detached"])
def test_build_cancellation_holds_lock_until_stage_descendants_stop(
    tmp_path, signum, phase, detached, force_kill=False
):
    """When the real build entry receives TERM or INT during a lightweight pnpm replacement stage.

    It must terminate the independent process group and hold the lock until writable descendants exit. The test controls
    exit timing through file handshakes, without masking leftover processes via business timeouts or repeated builds.

    Replacement tools only avoid installing dependencies; locks, build functions, signals, and descendant
    processes are all real. The stage's first process exits immediately on TERM, while a grandchild exits
    later, covering the bug of waiting only for the parent.

    """
    sandbox, tools, program = _build_cancellation_program(tmp_path, detached, phase)
    with (
        (tmp_path / "parent.log").open("w", encoding="utf-8") as error_log,
        subprocess.Popen(
            [sys.executable, "-c", program],
            env={**os.environ, "PATH": str(tools) + os.pathsep + os.environ["PATH"]},
            stdout=subprocess.DEVNULL,
            stderr=error_log,
        ) as parent,
    ):
        descendant = None
        lock = None
        try:
            deadline = time.monotonic() + 10
            while not (tmp_path / "descendant.pid").exists() and parent.poll() is None:
                assert time.monotonic() < deadline, "Stage descendant was not started"
                time.sleep(0.01)
            assert parent.poll() is None, (tmp_path / "parent.log").read_text()
            descendant = int((tmp_path / "descendant.pid").read_text())
            parent.send_signal(signum)
            deadline = time.monotonic() + 3
            while not (tmp_path / "still-writable").exists() and parent.poll() is None:
                assert time.monotonic() < deadline, "Cancellation did not reach stage descendant"
                time.sleep(0.01)
            lock = os.open(sandbox / "work/build.lock", os.O_RDWR)
            with pytest.raises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            assert (tmp_path / "termination-seen").exists()
            assert (tmp_path / "still-writable").exists()
            _assert_unrelated_child_running(tmp_path / "unrelated.pid")
            parent.send_signal(signal.SIGINT if signum == signal.SIGTERM else signal.SIGTERM)
            if not force_kill:
                (tmp_path / "allow-exit").touch()
            assert parent.wait(timeout=15 if force_kill else 5) != 0
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            state = Path(f"/proc/{descendant}/stat")
            assert not state.exists() or state.read_text(encoding="utf-8").split(") ", 1)[
                1
            ].startswith("Z")
            records = json.loads(
                next((sandbox / "work").glob("release-*/processes.json")).read_bytes()
            )
            assert any(item["cancelled"] and item["signal"] == signum for item in records)
        finally:
            (tmp_path / "allow-exit").touch()
            if descendant is not None:
                try:
                    os.killpg(os.getpgid(descendant), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if parent.poll() is None:
                parent.kill()
            parent.communicate()
            if (tmp_path / "unrelated.pid").exists():
                try:
                    os.kill(int((tmp_path / "unrelated.pid").read_text()), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if lock is not None:
                os.close(lock)


def test_process_scope_restores_handlers_and_preserves_command_results(tmp_path):
    """After the process scope exits, it must restore the caller's original TERM and INT behavior.

    It must preserve real command output and non-zero exit semantics; cancellation protection must not turn a
    failed command into success or pollute signal handlers in a later shared process.

    Both short commands run through real Python subprocesses, without replacing Popen or signal functions.

    """
    before = {number: signal.getsignal(number) for number in (signal.SIGTERM, signal.SIGINT)}
    with (
        (tmp_path / "build.lock").open("w", encoding="utf-8") as lock,
        process_scope(tmp_path, lock.fileno()) as managed,
    ):
        result = managed.run(
            [sys.executable, "-c", "print('captured')"],
            capture_output=True,
            text=True,
            check=True,
        )
        assert result.stdout == "captured\n"
        with pytest.raises(subprocess.CalledProcessError) as failure:
            managed.run([sys.executable, "-c", "raise SystemExit(7)"], check=True)
        assert failure.value.returncode == 7
    assert {number: signal.getsignal(number) for number in before} == before


def test_supervisor_loss_quarantines_build_before_another_tool_starts(tmp_path):
    """After a stage supervisor is killed abnormally, its independent descendants cannot be proven exited.

    A persistent quarantine marker must be left and the next build refused; the public build interface is called
    while the real leftover process is still alive, confirming no new write stage starts as an ordinary retry.

    The test kills only supervisors and leftovers it created, touching no existing build or database. Cleanup in finally
    explicitly terminates leftovers, and quarantine files exist only in the test temporary directory.

    """
    run = tmp_path / "work/release-test"
    run.mkdir(parents=True)
    pid_file = tmp_path / "orphan.pid"
    command = (
        "import os,signal; from pathlib import Path; "
        f"Path({str(pid_file)!r}).write_text(str(os.getpid())); "
        "os.kill(os.getppid(),signal.SIGKILL); signal.pause()"
    )
    try:
        with (tmp_path / "work/build.lock").open("w", encoding="utf-8") as lock:
            with process_scope(run, lock.fileno()) as managed:
                with pytest.raises(RuntimeError, match="quarantined"):
                    managed.run(
                        [sys.executable, "-c", command],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
        orphan = int(pid_file.read_text())
        assert Path(f"/proc/{orphan}/stat").read_text(encoding="utf-8").split(") ", 1)[1][0] != "Z"
        with pytest.raises(ValueError, match="quarantined"):
            build_release(BuildOptions(tmp_path))
        assert not (tmp_path / "output/server").exists()
    finally:
        if pid_file.exists():
            try:
                os.kill(int(pid_file.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_sync_tail_cancellation_keeps_previous_output_pointer(tmp_path):
    """When the synchronous packaging tail receives a cancellation signal before publish, it must abort.

    It must keep the old output pointer rather than only recording a flag and waiting for the next subprocess
    command to check; a real signal handshake simulates the publication boundary after tar or digest completion.

    This path deliberately starts no controlled stage subprocess, verifying the cancellation semantics of the
    outer Python scope itself. The atomic output function remains the real implementation, not a test double that
    only records calls.

    """
    output = tmp_path / "output"
    previous = output / "old"
    previous.mkdir(parents=True)
    (previous / "release.json").write_text('{"buildId":"old"}')
    (output / "server").symlink_to("old")
    candidate = tmp_path / "candidate"
    candidate.mkdir()
    raw = '{"buildId":"new","status":"VERIFIED","testsSkipped":false}'
    (candidate / "release.json").write_text(raw)
    (candidate / "sha256sums").write_text(sha256(raw.encode()).hexdigest() + "  release.json\n")
    program = (
        "import sys,signal,fcntl; from pathlib import Path\n"
        f"sys.path.insert(0,{str(ROOT / 'scripts')!r})\n"
        "from release_processes import process_scope\nfrom build_release import publish\n"
        f"root=Path({str(tmp_path)!r})\n"
        "with (root/'build.lock').open('w') as lock:\n"
        "    fcntl.flock(lock,fcntl.LOCK_EX)\n"
        "    with process_scope(root,lock.fileno()):\n"
        "        (root/'ready').touch(); signal.pause()\n"
        "        publish(root/'candidate',root/'output')\n"
    )
    with subprocess.Popen([sys.executable, "-c", program], stderr=subprocess.DEVNULL) as parent:
        try:
            deadline = time.monotonic() + 5
            while not (tmp_path / "ready").exists():
                assert parent.poll() is None and time.monotonic() < deadline
                time.sleep(0.01)
            parent.send_signal(signal.SIGTERM)
            assert parent.wait(timeout=5) != 0
            assert (output / "server").readlink() == Path("old")
            assert (output / "server/release.json").read_text() == '{"buildId":"old"}'
            assert candidate.exists()
            assert (
                json.loads((tmp_path / "cancellation.json").read_bytes())["signal"]
                == signal.SIGTERM
            )
        finally:
            if parent.poll() is None:
                parent.kill()
            parent.wait()


def test_detached_descendant_exceeding_grace_is_killed_before_unlock(tmp_path):
    """When an independent-session descendant refuses to exit after TERM, the real ten-second cleanup grace must expire.

    The supervisor must then kill and reap it, and the build lock may only be released afterward; this test does not
    change SDK or other business timeouts, nor does it kill the supervisor to substitute for reaping.

    It reuses the same file-handshake scenario but withholds the allow-exit marker to cover the actual KILL branch.

    """
    test_build_cancellation_holds_lock_until_stage_descendants_stop(
        tmp_path, 15, "build", True, force_kill=True
    )


@pytest.mark.parametrize(
    "case",
    json.loads((ROOT / "runtime/tests/fixtures/node24-versions.json").read_text()),
    ids=lambda case: case["version"] or "empty",
)
def test_release_probes_compatible_node_and_records_actual_tools(tmp_path, monkeypatch, case):
    """The release build first invokes a real subprocess to probe tool versions.

    A stable Node24 candidate should proceed to later source checks and leave a measured record, while other
    versions must fail before installation; lightweight tools replace only external binaries, while process
    supervision, the build entry, and record files still use official implementations.

    Git failing deterministically is a clear endpoint, avoiding dependency installation or running databases and
    browsers in tests. The shared matrix covers JavaScript and Python boundaries, so a rule for only one
    language is insufficient.

    """

    spec = importlib.util.spec_from_file_location(
        "veriq_node_policy_build", ROOT / "scripts/build_release.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    tools = tmp_path / "bin"
    tools.mkdir()
    versions = {"node": "v" + case["version"], "pnpm": "11.25.0", "uv": "uv 0.13.5"}
    for name, value in versions.items():
        tool = tools / name
        tool.write_text(f"#!{sys.executable}\nprint({value!r})\n")
        tool.chmod(0o700)
    git = tools / "git"
    git.write_text(f"#!{sys.executable}\nraise SystemExit(42)\n")
    git.chmod(0o700)
    monkeypatch.setenv("PATH", str(tools) + os.pathsep + os.environ["PATH"])
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    if case["supported"]:
        with pytest.raises(subprocess.CalledProcessError) as error:
            module.build_release(module.BuildOptions(checkout))
        assert error.value.returncode == 42
        records = list((checkout / "work").glob("release-*/tool-versions.json"))
        assert len(records) == 1
        assert json.loads(records[0].read_text()) == versions
    else:
        with pytest.raises(ValueError, match="Unsupported release tool version: node"):
            module.build_release(module.BuildOptions(checkout))
        assert not list((checkout / "work").glob("release-*/tool-versions.json"))
    assert not (checkout / "output").exists()


def _python_quality_checkout(tmp_path: Path, failed_tool: str) -> tuple[Path, Path]:
    """Create a temporary directory containing only source under check and lightweight external tools.

    Isolate installation and frontend stages so a real checker failure is the sole verification target.
    """
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    for directory in ["srv", "scripts", "tests"]:
        (checkout / directory).mkdir(parents=True, exist_ok=True)
    for name in ["pyproject.toml", "pylintrc"]:
        original = ROOT / "srv" / name
        if original.exists():
            shutil.copy2(original, checkout / "srv" / name)
    documentation = (
        "此模块提供发行门禁所需的最小有效源码，检查器发现错误后必须停止构建并保留原有输出产物。"
    )
    value = "missing_value" if failed_tool == "pylint" else '{"items":[1,2,3]}'
    (checkout / "scripts/quality_fixture.py").write_text(
        f'"""{documentation}"""\n\nVALUE = {value}\n', encoding="utf-8"
    )
    tools = tmp_path / "bin"
    tools.mkdir()
    versions = {"node": "v24.22.1", "pnpm": "11.25.0", "uv": "uv 0.13.5"}
    for name, version in versions.items():
        tool = tools / name
        tool.write_text(f"#!{sys.executable}\nimport sys\nprint({version!r})\n")
        tool.chmod(0o700)
    git = tools / "git"
    git.write_text(
        f"#!{sys.executable}\nimport sys\n"
        "if sys.argv[1] == 'rev-parse': print('fixture-source-identity')\n"
    )
    git.chmod(0o700)
    return checkout, tools


@pytest.mark.parametrize("failed_tool", ["pylint", "black"])
@pytest.mark.parametrize("skip_tests", [False, True], ids=["normal", "skip-tests"])
def test_python_quality_failure_stops_release_before_artifacts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failed_tool: str, skip_tests: bool
) -> None:
    """When a real checker finds a temporary source error, it must record failure and block later artifact stages.

    An emergency test skip must not bypass these two newly added static gates.

    External installation and frontend staging use lightweight stand-ins; checkers, process supervision, failure
    records, and output directories run official code, and this does not claim a complete release passes.
    """
    spec = importlib.util.spec_from_file_location(
        "veriq_quality_build", ROOT / "scripts/build_release.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    checkout, tools = _python_quality_checkout(tmp_path, failed_tool)
    monkeypatch.setenv("PATH", str(tools) + os.pathsep + os.environ["PATH"])
    monkeypatch.setattr(module, "stage_web", lambda *arguments: {})
    monkeypatch.setattr(module, "stage_examples", lambda *arguments: {})
    with pytest.raises(RuntimeError, match=f"Release phase failed: {failed_tool};"):
        module.build_release(
            module.BuildOptions(checkout, skip_tests=skip_tests, reason="fixture validation")
        )
    runs = list((checkout / "work").glob("release-*"))
    assert len(runs) == 1
    records = json.loads((runs[0] / "commands.json").read_text())
    assert records[-1]["name"] == failed_tool
    assert records[-1]["exitCode"] != 0
    assert all(record["cwd"] == str(checkout) for record in records)
    assert all(record["exitCode"] == 0 for record in records[:-1])
    assert records[-1]["argv"][:3] == [sys.executable, "-m", failed_tool]
    diagnostic = (runs[0] / f"{failed_tool}.log").read_text()
    assert ("undefined-variable" if failed_tool == "pylint" else "would reformat") in diagnostic
    assert not (checkout / "output").exists()
    assert not (checkout / "work/server-wheel").exists()
    assert not list(runs[0].rglob("release.json"))


def _write_namespace_imports(checkout: Path, pythonpath_case: str) -> str | None:
    """
    Place one real module in each of the service-acceptance and root-acceptance namespaces.

    Then let a script within the release check scope reference both modules by full package name.

    The temporary checkout keeps the server package marker so checkers still resolve the service-acceptance
    namespace per the real checkout's package structure when a server install exists. The external path contains
    two directories and empty entries; the first directory's same-named module supplies a value, the second
    supplies another unique dependency.
    """
    shutil.copyfile(ROOT / "srv/__init__.py", checkout / "srv/__init__.py")
    documentation = '"""\n此模块参与真实发行静态检查，常量被另一个文件通过完整包名读取以验证跨目录导入能够解析。\n"""\n'
    for directory, filename in [
        ("srv/tests", "service_peer.py"),
        ("tests/acceptance", "acceptance_peer.py"),
    ]:
        (checkout / directory).mkdir()
        (checkout / directory / filename).write_text(
            documentation + "\nVALUE = 1\n", encoding="utf-8"
        )
    imports = "from srv.tests import service_peer\nfrom tests.acceptance import acceptance_peer\n"
    expression = "service_peer.VALUE + acceptance_peer.VALUE"
    caller_path = None if pythonpath_case == "unset" else ""
    if pythonpath_case == "external":
        first, second = (checkout.parent / name for name in ("first", "second"))
        first.mkdir()
        second.mkdir()
        (first / "external_peer.py").write_text("VALUE = 2\n", encoding="utf-8")
        (second / "external_peer.py").write_text("OTHER = 3\n", encoding="utf-8")
        (second / "external_tail.py").write_text("VALUE = 4\n", encoding="utf-8")
        caller_path = os.pathsep.join(["", str(first), "", str(second), ""])
        imports = "import external_peer\nimport external_tail\n\n" + imports
        expression += " + external_peer.VALUE + external_tail.VALUE"
    (checkout / "scripts/release_namespace_consumer.py").write_text(
        f"{documentation}\n{imports}\nVALUE = {expression}\n", encoding="utf-8"
    )
    return caller_path


def _observe_release_phase_paths(
    monkeypatch: pytest.MonkeyPatch,
) -> dict[tuple[str, ...], tuple[str | None, str | None]]:
    """
    Record two synthetic search paths at the real stage process entry to check propagation scope.

    Execute the process call unchanged and return the real exit result for the builder to decide.
    """
    processes_type = sys.modules["release_processes"].ReleaseProcesses
    real_run = typing.cast(
        collections.abc.Callable[..., subprocess.CompletedProcess[str | bytes]],
        processes_type.run,
    )
    paths: dict[tuple[str, ...], tuple[str | None, str | None]] = {}

    def run_with_paths(
        processes: object, argv: list[str], **kwargs: object
    ) -> subprocess.CompletedProcess[str | bytes]:
        """
        Observe only search paths explicitly passed to the stage.

        Inherited calls such as tool probing and source binding are still handed to the supervisor with original
        arguments.
        """
        environment = typing.cast("dict[str, str] | None", kwargs.get("env"))
        if environment is not None:
            paths[tuple(argv)] = (
                environment.get("PYTHONPATH"),
                environment.get("MYPYPATH"),
            )
        return real_run(processes, argv, **kwargs)

    monkeypatch.setattr(processes_type, "run", run_with_paths)
    return paths


@pytest.mark.parametrize("pythonpath_case", ["unset", "empty", "external"])
@pytest.mark.parametrize("skip_tests", [False, True], ids=["normal", "skip-tests"])
def test_release_pylint_resolves_checkout_namespaces(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    pythonpath_case: str,
    skip_tests: bool,
) -> None:
    """
    The release's real Pylint must resolve both repository namespaces and caller-provided modules.

    The unformatted pinned source then fails at the Black stage. Normal and emergency modes both verify stage order and
    exit records, and confirm other stages and the parent process keep their original search paths.
    """
    spec = importlib.util.spec_from_file_location(
        "veriq_namespace_build", ROOT / "scripts/build_release.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, module)
    spec.loader.exec_module(module)
    checkout, tools = _python_quality_checkout(tmp_path, "black")
    caller_path = _write_namespace_imports(checkout, pythonpath_case)
    if caller_path is None:
        monkeypatch.delenv("PYTHONPATH", raising=False)
    else:
        monkeypatch.setenv("PYTHONPATH", caller_path)
    monkeypatch.setenv("PATH", str(tools) + os.pathsep + os.environ["PATH"])
    monkeypatch.setenv("MYPYPATH", "caller-mypy-path")
    monkeypatch.setattr(module, "stage_web", lambda *arguments: {})
    monkeypatch.setattr(module, "stage_examples", lambda *arguments: {})
    paths = _observe_release_phase_paths(monkeypatch)
    with pytest.raises(RuntimeError, match="Release phase failed: black;"):
        module.build_release(
            module.BuildOptions(checkout, skip_tests=skip_tests, reason="fixture validation")
        )
    run = next((checkout / "work").glob("release-*"))
    records = json.loads((run / "commands.json").read_text(encoding="utf-8"))
    assert [record["name"] for record in records] == [
        "pnpm-install",
        "web-check",
        "web-build",
        "python-sync",
        "types",
        "lint",
        "format",
        "pylint",
        "black",
    ]
    assert all(record["cwd"] == str(checkout) for record in records)
    assert [record["exitCode"] for record in records] == [0] * 8 + [1]
    assert records[-2]["argv"][:3] == [sys.executable, "-m", "pylint"]
    assert records[-2]["argv"][3:5] == ["--rcfile", "srv/pylintrc"]
    assert records[-2]["argv"][5:] == ["srv", "scripts", "tests"]
    assert records[-1]["argv"][:3] == [sys.executable, "-m", "black"]
    diagnostic = (run / "black.log").read_text(encoding="utf-8")
    assert f"would reformat {checkout / 'scripts/quality_fixture.py'}" in diagnostic
    pylint_path = str(checkout)
    if pythonpath_case == "external":
        pylint_path = os.pathsep.join(
            [pylint_path, str(tmp_path / "first"), str(tmp_path / "second")]
        )
    assert paths == {
        tuple(record["argv"]): (
            pylint_path if record["name"] == "pylint" else caller_path,
            os.pathsep.join([str(checkout), str(checkout / "scripts")]),
        )
        for record in records
    }
    assert os.environ.get("PYTHONPATH") == caller_path
    assert os.environ["MYPYPATH"] == "caller-mypy-path"
    assert not (checkout / "output").exists()
    assert not (checkout / "work/server-wheel").exists()
    assert not list(run.rglob("release.json"))


@pytest.mark.parametrize("invalid_format", [False, True], ids=["valid", "invalid"])
@pytest.mark.parametrize("skip_tests", [False, True], ids=["normal", "skip-tests"])
def test_ruff_format_uses_service_config_and_stops_before_artifacts(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    skip_tests: bool,
    invalid_format: bool,
) -> None:
    """The release format gate must accept root source allowed by the service's hundred-column configuration.

    On an actual format error it must keep a failure record and block artifact generation.

    External installation keeps using lightweight tools; real checkers and process supervision stay running.
    Valid source stops later when a type directory is missing, which does not mean a complete release passes.
    """
    spec = importlib.util.spec_from_file_location(
        "veriq_format_build", ROOT / "scripts/build_release.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    checkout = _python_quality_checkout(tmp_path, "ruff-format")[0]
    source = (
        '"""此模块提供发行门禁所需的最小有效源码，检查器发现错误后必须停止构建并保留原有输出产物。"""\n\n'
        'VALUE = ("server-component-identifier", "runtime-component-identifier", "desktop-component-name")\n'
    )
    (checkout / "scripts/quality_fixture.py").write_text(source, encoding="utf-8")
    implicit = subprocess.run(
        [sys.executable, "-m", "ruff", "format", "--check", "srv", "scripts", "tests"],
        cwd=checkout,
        capture_output=True,
        text=True,
        check=False,
    )
    assert implicit.returncode == 1
    assert "Would reformat: scripts/quality_fixture.py" in implicit.stdout
    monkeypatch.setenv("PATH", str(tmp_path / "bin") + os.pathsep + os.environ["PATH"])
    monkeypatch.setattr(module, "stage_web", lambda *arguments: {})
    monkeypatch.setattr(module, "stage_examples", lambda *arguments: {})
    run_process = sys.modules["release_processes"].ReleaseProcesses.run

    def run_with_format_input(processes, argv, **kwargs):
        """Inject legal but misformatted source only after prior checks pass.

        This lets the real format checker independently prove the stage fails closed and blocks artifacts.
        """
        if invalid_format and argv[1:4] == ["-m", "ruff", "format"]:
            (checkout / "scripts/quality_fixture.py").write_text(
                source.replace("VALUE = ", "VALUE="), encoding="utf-8"
            )
        return run_process(processes, argv, **kwargs)

    monkeypatch.setattr(
        sys.modules["release_processes"].ReleaseProcesses, "run", run_with_format_input
    )
    failed_phase = "ruff-format" if invalid_format else "mypy"
    with pytest.raises(RuntimeError, match=f"Release phase failed: {failed_phase};"):
        module.build_release(
            module.BuildOptions(checkout, skip_tests=skip_tests, reason="fixture validation")
        )
    run = next((checkout / "work").glob("release-*"))
    records = json.loads((run / "commands.json").read_text())
    assert records[-1]["name"] == failed_phase
    assert records[-1]["exitCode"] != 0
    assert all(record["exitCode"] == 0 for record in records[:-1])
    assert all(record["cwd"] == str(checkout) for record in records)
    records = {record["name"]: record for record in records}
    assert records["ruff"]["argv"] == [
        sys.executable,
        "-m",
        "ruff",
        "check",
        "srv",
        "scripts",
        "tests",
    ]
    assert records["ruff-format"]["argv"][:4] == [
        sys.executable,
        "-m",
        "ruff",
        "format",
    ]
    assert records["ruff-format"]["argv"][4:7] == [
        "--config",
        "srv/pyproject.toml",
        "--check",
    ]
    assert records["ruff-format"]["argv"][7:] == ["srv", "scripts", "tests"]
    if invalid_format:
        assert "Would reformat: scripts/quality_fixture.py" in (run / "ruff-format.log").read_text()
    else:
        assert records["ruff-format"]["exitCode"] == 0
        assert (checkout / "scripts/quality_fixture.py").read_text(encoding="utf-8") == source
    assert not (checkout / "output").exists()
    assert not (checkout / "work/server-wheel").exists()
    assert not list(run.rglob("release.json"))
