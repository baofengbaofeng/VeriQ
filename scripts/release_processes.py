"""Run release subprocesses in a dedicated process group and return only after no descendant can write shared state.

Cancellation signals within the build-lock scope become cleanable exceptions. Installation probes and SBOM calls also
use the same entry point. This module targets only Linux release builds and does not modify global subprocess
functions. The stage supervisor uses a kernel subreaper and actually reaps orphaned descendants that have separate
sessions.
"""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
import json
from pathlib import Path
import signal
import subprocess
import time
import sys
from typing import Any

# Release helpers depend only on this explicit run entry point to obtain real exit codes and output; normal standalone
# invocation may still use subprocess.run, while the locked build injects a controlled process-group implementation to
# cover every direct child path.
RunProcess = Callable[..., subprocess.CompletedProcess[Any]]


class BuildCancelled(RuntimeError):
    """Cancellation is a build failure that carries the original TERM or INT signal for command records and diagnostics.

    It may propagate to the caller only after process cleanup and lock-release ordering are guaranteed, and it must not
    write a successful release marker. A second signal only updates the cancellation state and cannot interrupt
    descendant cleanup that has already started.
    """


@dataclass
class _ReleaseStage:
    """Bind the stage supervisor, exit proof, and command state so cleanup and records read evidence from one launch."""

    proof: Path
    supervisor: subprocess.Popen[Any]
    command_exit: int | None = None

    @classmethod
    def start(
        cls, proof: Path, lock_fd: int, argv: list[str], options: dict[str, Any]
    ) -> "_ReleaseStage":
        """The supervisor inherits the build lock and enters a separate session before starting the stage command.

        Starting the actual stage command in the supervisor keeps its descendants from inheriting the lock descriptor.
        """
        return cls(
            proof,
            subprocess.Popen(
                [
                    sys.executable,
                    str(Path(__file__).with_name("release_child.py")),
                    str(proof),
                    *argv,
                ],
                start_new_session=True,
                pass_fds=(lock_fd,),
                **options,
            ),
        )


class ReleaseProcesses:
    """Record every build process group and protect installation, inventory-export, and SBOM children too.

    The class provides a run entry point compatible with existing release helpers, so protecting only top-level commands
    cannot miss installation, inventory-export, or SBOM subprocesses; callers must enter the signal scope while holding
    the build lock. It does not replace global Popen, so other callers and test processes are unaffected. Each stage
    supervisor adopts only its own descendants and does not enumerate or terminate the caller's other child processes.
    """

    def __init__(self, evidence: Path, lock_fd: int) -> None:
        """Create one recorder per build, and register active process references only after Popen actually succeeds.

        The evidence path belongs to that build's unique run directory. A signal received during startup is recorded
        first, which avoids an escape window between child creation and registration. Output contains only argv, cwd,
        and public process state, never environment variables or standard input.
        """
        self.evidence = evidence
        self.lock_fd = lock_fd
        self.records: list[dict[str, Any]] = []
        self.active: _ReleaseStage | None = None
        self.cancel_signal: int | None = None
        self.spawning = False
        self.cleaning = False

    def cancel(self, number: int, _frame: Any) -> None:
        """Use one cancellation path for TERM and INT across the entire lock period.

        An indivisible startup or cleanup window only records the signal; otherwise cancellation is raised immediately,
        stopping both synchronous file processing and waiting child processes before they take further release steps.
        The signal handler does not wait for processes directly; reaping is performed by the run entry point and the
        outer scope.
        """
        if self.cancel_signal is None:
            self.cancel_signal = number
        if not self.spawning and not self.cleaning:
            raise BuildCancelled(f"Build cancelled by signal {self.cancel_signal}")

    def stop(self) -> None:
        """Notify only the stage supervisor, then check the full exit proof after it reaps separate-session descendants.

        The supervisor inherits the same build-lock descriptor, so the outer layer does not kill it when the ten-second
        grace period expires and lose browser descendants. If the supervisor exits abnormally without a proof, write a
        quarantine marker and make later builds refuse before starting any tool. The normal exit code comes from the
        actual command, while the supervisor's own exit code is retained separately.
        """
        self.cleaning = True
        stage = self.active
        if stage is None:
            return
        process = stage.supervisor
        if process.poll() is None:
            process.send_signal(signal.SIGTERM)
        process.wait()
        self.active = None
        try:
            proof = json.loads(stage.proof.read_bytes())
            if proof.get("treeStopped") is not True:
                raise ValueError("Missing descendant completion proof")
            stage.command_exit = proof["leaderExitCode"]
            if self.cancel_signal is None and proof.get("cancelSignal") is not None:
                self.cancel_signal = proof["cancelSignal"]
        except (OSError, ValueError, KeyError, TypeError):
            (self.evidence.parent / "build-unsafe.json").write_text(
                json.dumps(
                    {
                        "reason": "Stage supervisor lost without descendant completion proof",
                        "run": str(self.evidence),
                        "supervisorPid": process.pid,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            raise RuntimeError("Release supervisor failed; build state quarantined") from None

    def run(self, argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[Any]:
        """Launch the real command from an argument array and wait for its result in a separate group.

        The entry point supports the captured-output and check options required by existing helpers. Success, non-zero
        exit, and cancellation are all persisted, and any exception terminates the whole group of descendants before it
        returns to the caller. A signal during Popen creation is deferred until the active reference is registered. Even
        when the direct child returns normally, the supervisor reaps separate-session descendants it left behind.
        """
        self.cleaning = False
        check = kwargs.pop("check", False)
        if kwargs.pop("capture_output", False):
            kwargs["stdout"] = subprocess.PIPE
            kwargs["stderr"] = subprocess.PIPE
        started = time.time()
        stage = None
        failed = False
        proof = self.evidence / f"child-{len(self.records)}.json"
        try:
            self.spawning = True
            try:
                stage = _ReleaseStage.start(proof, self.lock_fd, argv, kwargs)
                self.active = stage
            finally:
                self.spawning = False
            if self.cancel_signal is not None:
                raise BuildCancelled(f"Build cancelled by signal {self.cancel_signal}")
            stdout, stderr = stage.supervisor.communicate()
            self.stop()
            result = subprocess.CompletedProcess(
                argv,
                (
                    stage.command_exit
                    if stage.command_exit is not None
                    else stage.supervisor.returncode
                ),
                stdout,
                stderr,
            )
            if self.cancel_signal is not None:
                raise BuildCancelled(f"Build cancelled by signal {self.cancel_signal}")
            if check:
                result.check_returncode()
            return result
        except BaseException:
            failed = True
            self.stop()
            raise
        finally:
            self.cleaning = True
            process = stage.supervisor if stage else None
            streams = (process.stdout, process.stderr, process.stdin) if process else ()
            for stream in streams:
                if stream is not None:
                    stream.close()
            self.records.append(
                {
                    "argv": argv,
                    "processGroup": process.pid if process else None,
                    "cwd": str(kwargs.get("cwd", Path.cwd())),
                    "started": started,
                    "finished": time.time(),
                    "exitCode": stage.command_exit if stage else None,
                    "supervisorExitCode": process.returncode if process else None,
                    "failed": failed
                    or (process is not None and process.returncode not in {None, 0}),
                    "cancelled": self.cancel_signal is not None,
                    "signal": self.cancel_signal,
                }
            )
            (self.evidence / "processes.json").write_text(
                json.dumps(self.records, indent=2) + "\n", encoding="utf-8"
            )
            self.cleaning = failed or self.cancel_signal is not None
            if self.cancel_signal is not None and not failed:
                raise BuildCancelled(f"Build cancelled by signal {self.cancel_signal}")


@contextmanager
def process_scope(evidence: Path, lock_fd: int) -> Iterator[ReleaseProcesses]:
    """Install TERM and INT handlers while the caller holds the build lock and restore them after cleanup.

    All owned active processes are stopped before the original handlers are restored. Helpers receive only an explicit
    runner and do not depend on global replacement or uncontrolled background reaper threads. The outer context holds
    the lock, so the actual exit check in finally runs before the lock is released.
    """
    managed = ReleaseProcesses(evidence, lock_fd)
    previous = {number: signal.getsignal(number) for number in (signal.SIGTERM, signal.SIGINT)}
    try:
        for number in previous:
            signal.signal(number, managed.cancel)
        yield managed
    finally:
        try:
            managed.stop()
            if managed.cancel_signal is not None:
                (evidence / "cancellation.json").write_text(
                    json.dumps(
                        {
                            "cancelled": True,
                            "signal": managed.cancel_signal,
                            "activeProcessGroup": None,
                            "finished": time.time(),
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
        finally:
            for number, handler in previous.items():
                signal.signal(number, handler)
