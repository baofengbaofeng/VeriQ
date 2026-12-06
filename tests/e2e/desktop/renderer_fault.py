"""Recovery acceptance injects one abnormal termination only into the UI renderer confirmed by the Electron main window.

That renderer is bound by pidfd. The boundary does not stop the Agent or business browser; the window role is first
verified by the trusted main process, and identity, ancestry, or platform-capability mismatches are rejected with no
numeric-PID signal or retry fallback.
"""

import json
import os
from pathlib import Path
import re
import select
import signal
import sys

from pidfd import open_pidfd, send_pidfd_signal


class FaultRejected(RuntimeError):
    """Stable rejection codes exist only for QA to explain fault-injection boundaries.

    They carry no command lines, private paths, or business data; a rejected target never enters the
    signal-sending branch, and callers must not treat rejection as proof of exit.
    """


def identity(pid: int) -> dict:
    """Read a host process's UID, start clock, and parent, excluding PID reuse via the start clock.

    The final signal is still sent only through the already-open kernel pidfd.
    """
    directory = Path(f"/proc/{pid}")
    raw = (directory / "stat").read_text()
    fields = raw[raw.rfind(")") + 2 :].split()
    return {
        "pid": pid,
        "uid": directory.stat().st_uid,
        "start": fields[19],
        "parent": int(fields[1]),
        "state": fields[0],
    }


def matches(actual: dict, pid: int, uid: int, start: str) -> bool:
    """Identity must match PID, UID, and kernel start clock together.

    A zombie or exited state must not be injected again as an active UI renderer, avoiding repeated signals to a
    finished target.
    """
    return (
        actual["pid"] == pid
        and actual["uid"] == uid
        and actual["start"] == start
        and actual["state"] not in {"Z", "X"}
    )


def check_fd(fd: int, pid: int) -> None:
    """fdinfo must still point to the expected process and the pidfd must not yet be ready.

    An exited target cannot pass even if its numeric PID is reused; when exact identity cannot be read, fail closed.
    """
    info = Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="ascii")
    actual = re.search(r"^Pid:\s*(-?\d+)\s*$", info, re.MULTILINE)
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    if actual is None or int(actual[1]) != pid or poll.poll(0):
        raise FaultRejected("RENDERER_PIDFD_IDENTITY_MISMATCH")


def _validated_processes(request: dict) -> tuple[int, int, int, Path]:
    """Validate the fixture request, owner and Electron executable before opening a process descriptor."""
    if sys.platform != "linux" or sys.version_info[:2] != (3, 12):
        raise FaultRejected("RENDERER_FAULT_PLATFORM_REQUIRED")
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise FaultRejected("RENDERER_PIDFD_REQUIRED")
    if set(request) != {
        "mainPid",
        "rendererPid",
        "uid",
        "mainStart",
        "rendererStart",
        "executable",
    }:
        raise FaultRejected("RENDERER_FAULT_INPUT_INVALID")
    main, target, uid = request["mainPid"], request["rendererPid"], request["uid"]
    if (
        any(not isinstance(value, int) or isinstance(value, bool) for value in (main, target, uid))
        or min(main, target) <= 1
        or main == target
        or uid != os.getuid()
    ):
        raise FaultRejected("RENDERER_FAULT_OWNER_MISMATCH")
    for field in ("mainStart", "rendererStart"):
        if not isinstance(request[field], str) or not re.fullmatch(r"\d{1,32}", request[field]):
            raise FaultRejected("RENDERER_FAULT_INPUT_INVALID")
    raw_executable = request["executable"]
    if not isinstance(raw_executable, str) or not Path(raw_executable).is_absolute():
        raise FaultRejected("RENDERER_FAULT_INPUT_INVALID")
    executable = Path(raw_executable).resolve(strict=True)
    if executable.name != "electron":
        raise FaultRejected("RENDERER_ELECTRON_EXECUTABLE_REQUIRED")
    return main, target, uid, executable


def inject(request: dict) -> dict:
    """Open a stable process handle first, then recheck the trusted main process binding.

    Verify the UI executable and the bounded ancestry chain leading to a same-identity main process; only one
    SIGKILL induces real process loss, observed through the same handle. A successful send does not mean recovery
    or business stop.
    """
    main, target, uid, executable = _validated_processes(request)
    fd = open_pidfd(target, 0)
    try:
        check_fd(fd, target)
        if not matches(identity(main), main, uid, request["mainStart"]) or not matches(
            identity(target), target, uid, request["rendererStart"]
        ):
            raise FaultRejected("RENDERER_FAULT_IDENTITY_MISMATCH")
        if (
            Path(f"/proc/{main}/exe").resolve() != executable
            or Path(f"/proc/{target}/exe").resolve() != executable
        ):
            raise FaultRejected("RENDERER_FAULT_EXECUTABLE_MISMATCH")
        cursor = target
        ancestors = []
        for _ in range(16):
            current = identity(cursor)
            if current["uid"] != uid or Path(f"/proc/{cursor}/exe").resolve() != executable:
                raise FaultRejected("RENDERER_FAULT_ANCESTRY_MISMATCH")
            ancestors.append(cursor)
            if cursor == main:
                break
            cursor = current["parent"]
            if cursor <= 1 or cursor in ancestors:
                raise FaultRejected("RENDERER_FAULT_ANCESTRY_MISMATCH")
        if ancestors[-1] != main:
            raise FaultRejected("RENDERER_FAULT_ANCESTRY_MISMATCH")
        check_fd(fd, target)
        if not matches(identity(main), main, uid, request["mainStart"]) or not matches(
            identity(target), target, uid, request["rendererStart"]
        ):
            raise FaultRejected("RENDERER_FAULT_IDENTITY_MISMATCH")
        send_pidfd_signal(fd, signal.SIGKILL)
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        if not any(flags & select.POLLIN for _fd, flags in poll.poll(3000)):
            raise FaultRejected("RENDERER_FAULT_EXIT_NOT_OBSERVED")
        return {
            "mainPid": main,
            "rendererPid": target,
            "uid": uid,
            "mainStart": request["mainStart"],
            "rendererStart": request["rendererStart"],
            "ancestors": ancestors,
            "signal": "SIGKILL",
            "pidfdBound": True,
            "exitObserved": True,
        }
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2 or len(sys.argv[1]) > 4096:
            raise FaultRejected("RENDERER_FAULT_INPUT_INVALID")
        result = inject(json.loads(sys.argv[1]))
        print(json.dumps(result), flush=True)
    except (FaultRejected, OSError, ValueError, TypeError) as error:
        code = (
            str(error) if isinstance(error, FaultRejected) else "RENDERER_FAULT_OS_OR_INPUT_ERROR"
        )
        print(json.dumps({"faultError": code}), file=sys.stderr, flush=True)
        sys.exit(1)
