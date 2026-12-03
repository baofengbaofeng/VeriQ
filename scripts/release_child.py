"""Use an independent Linux supervisor for each release stage to adopt orphaned descendants before proving completion.

The supervisor covers the actual path where a Playwright browser starts another session. Only after waitpid confirms
that no child processes remain does it write a completion proof and exit, and the inherited build lock remains valid
until then. This process is not part of the product runtime and does not change the caller's global subreaper
attribute. The actual command inherits the original environment, working directory, and standard streams but cannot
inherit the build-lock descriptor.
"""

from collections.abc import Callable
import ctypes
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def _children() -> list[int]:
    """Enumerate direct children by kernel PPID, including separate-session orphans adopted by the subreaper.

    This single-threaded process reaps those PIDs only in the next waitpid round, so signals sent in this round cannot
    hit an unrelated reused process. Do not rely on the optional proc children file and do not guess ownership by name
    or original process group.
    """
    result = []
    for path in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = path.read_text().rsplit(") ", 1)[1].split()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if int(fields[1]) == os.getpid():
            result.append(int(path.parent.name))
    return result


def supervise(argv: list[str], state: Path) -> int:
    """Record cancellation, enable the kernel subreaper, start the stage command, and reap all adopted descendants.

    Signal handlers only record cancellation. After cancellation or first-process exit, all adopted descendants are
    cleaned up, escalating to KILL after ten seconds but never killing the supervisor to pretend the subtree stopped.
    ECHILD is the only proof of completion, and zombies are actually reaped by this supervisor. Failure diagnostics use
    English, and an unknown cleanup state does not write a treeStopped success proof.
    """
    requested: int | None = None

    def cancel(number: int, _frame: object) -> None:
        """Record only the first TERM or INT and continue reaping descendants instead of exiting with the first process.

        Repeated signals also leave the wait uninterrupted, so the outer lock keeps covering descendants that can still
        write shared state. Cleanup and grace escalation run in the single-threaded main loop, not in the signal
        handler.
        """
        nonlocal requested
        if requested is None:
            requested = number

    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, cancel)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "Cannot establish release child subreaper")
    return _wait_for_tree(subprocess.Popen(argv, close_fds=True), state, lambda: requested)


def _reap_ready(
    leader: subprocess.Popen[bytes], signalled: set[tuple[int, int]]
) -> tuple[bool, int]:
    """Reap exited direct children, update the leader exit code, and report completion only when none remain.

    The kernel confirms that no child processes remain.
    """
    reaped = 0
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return True, reaped
        if pid == 0:
            return False, reaped
        reaped += 1
        signalled.discard((pid, signal.SIGTERM))
        signalled.discard((pid, signal.SIGKILL))
        if pid == leader.pid:
            leader.returncode = os.waitstatus_to_exitcode(status)


def _signal_children(signalled: set[tuple[int, int]], number: int) -> None:
    """Send the current signal once to verified direct children and leave disappeared processes for the next round."""
    for child in _children():
        if (child, number) in signalled:
            continue
        try:
            os.kill(child, number)
        except ProcessLookupError:
            pass
        signalled.add((child, number))


def _wait_for_tree(
    leader: subprocess.Popen[bytes], state: Path, cancelled: Callable[[], int | None]
) -> int:
    """Reap the leader and adopted descendants, starting one grace period on cancellation or leader exit.

    Proof is written only after exit is confirmed.
    """
    deadline: float | None = None
    signalled: set[tuple[int, int]] = set()
    reaped = 0
    diagnostics = False
    while True:
        empty, count = _reap_ready(leader, signalled)
        reaped += count
        leader_code = leader.returncode
        if empty:
            state.write_text(
                json.dumps(
                    {
                        "treeStopped": True,
                        "leaderExitCode": leader_code,
                        "cancelSignal": cancelled(),
                        "reapedChildren": reaped,
                        "finished": time.time(),
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            if (requested := cancelled()) is not None:
                return 128 + requested
            if leader_code is None:
                return 125
            return leader_code if leader_code >= 0 else 128 - leader_code
        if cancelled() is not None or leader_code is not None:
            if deadline is None:
                deadline = time.monotonic() + 10
            number = signal.SIGKILL if time.monotonic() >= deadline else signal.SIGTERM
            try:
                _signal_children(signalled, number)
            except OSError:
                if not diagnostics:
                    print(
                        "Release descendant inspection failed; retaining build lock",
                        file=sys.stderr,
                    )
                    diagnostics = True
        time.sleep(0.01)


if __name__ == "__main__":
    try:
        raise SystemExit(supervise(sys.argv[2:], Path(sys.argv[1])))
    except (OSError, ValueError, IndexError):
        print(
            "Release supervisor failed without a complete descendant proof",
            file=sys.stderr,
        )
        raise SystemExit(125) from None
