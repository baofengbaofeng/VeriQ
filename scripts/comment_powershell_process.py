"""Manage the PowerShell parser subprocess with a dedicated process group or Windows Job and use files for output.

Ordinary files eliminate the risk of waiting on inherited pipes for EOF.
"""

import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import signal
import subprocess
import time
from typing import Any


class ProcessBudgetError(ValueError):
    """Expose only fixed error categories so OS paths and process output cannot enter the audit log.

    Such details must not pass through exception text into the formal comment-audit log.
    """

    def __init__(self, category: str, cleanup_complete: bool = True) -> None:
        self.cleanup_complete = cleanup_complete
        super().__init__(category)


class WindowsJob:
    """Start Windows suspended, join a kill-on-close Job, and resume the initial thread only after confinement.

    The Job forbids breakaway and terminates on close, and the initial thread is not resumed before confinement.
    """

    def __init__(self) -> None:
        self.api: Any = getattr(ctypes, "WinDLL")("kernel32", use_last_error=True)
        self.handle: Any = None
        for name, args, result in (
            ("CreateJobObjectW", [ctypes.c_void_p, wintypes.LPCWSTR], wintypes.HANDLE),
            (
                "SetInformationJobObject",
                [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD],
                wintypes.BOOL,
            ),
            (
                "QueryInformationJobObject",
                [
                    wintypes.HANDLE,
                    ctypes.c_int,
                    ctypes.c_void_p,
                    wintypes.DWORD,
                    ctypes.c_void_p,
                ],
                wintypes.BOOL,
            ),
            (
                "AssignProcessToJobObject",
                [wintypes.HANDLE, wintypes.HANDLE],
                wintypes.BOOL,
            ),
            ("TerminateJobObject", [wintypes.HANDLE, wintypes.UINT], wintypes.BOOL),
            (
                "OpenProcess",
                [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD],
                wintypes.HANDLE,
            ),
            (
                "OpenThread",
                [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD],
                wintypes.HANDLE,
            ),
            (
                "CreateToolhelp32Snapshot",
                [wintypes.DWORD, wintypes.DWORD],
                wintypes.HANDLE,
            ),
            ("Thread32First", [wintypes.HANDLE, ctypes.c_void_p], wintypes.BOOL),
            ("Thread32Next", [wintypes.HANDLE, ctypes.c_void_p], wintypes.BOOL),
            ("ResumeThread", [wintypes.HANDLE], wintypes.DWORD),
            ("CloseHandle", [wintypes.HANDLE], wintypes.BOOL),
        ):
            method = getattr(self.api, name)
            method.argtypes, method.restype = args, result
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise ProcessBudgetError("PowerShell process isolation failed")

        # The Windows Job extended-limit structure sets only KILL_ON_JOB_CLOSE; unspecified limits such as working sets
        # must remain zero.
        BasicLimits = type(
            "BasicLimits",
            (ctypes.Structure,),
            {
                "_fields_": [
                    ("times", ctypes.c_int64 * 2),
                    ("flags", wintypes.DWORD),
                    ("working_sets", ctypes.c_size_t * 2),
                    ("active", wintypes.DWORD),
                    ("affinity", ctypes.c_size_t),
                    ("classes", wintypes.DWORD * 2),
                ]
            },
        )

        ExtendedLimits = type(
            "ExtendedLimits",
            (ctypes.Structure,),
            {
                "_fields_": [
                    ("basic", BasicLimits),
                    ("io", ctypes.c_uint64 * 6),
                    ("memory", ctypes.c_size_t * 4),
                ]
            },
        )

        limits = ExtendedLimits()
        limits.basic.flags = 0x2000
        if not self.api.SetInformationJobObject(
            self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)
        ):
            self.close()
            raise ProcessBudgetError("PowerShell process isolation failed")

    def attach(self, process: subprocess.Popen[bytes]) -> None:
        """Assign the Job only to a suspended process and never continue with incomplete process isolation.

        If assignment fails, the caller terminates the suspended direct child.
        """
        handle = self.api.OpenProcess(0x1101, False, process.pid)
        if not handle:
            raise ProcessBudgetError("PowerShell process isolation failed")
        try:
            if not self.api.AssignProcessToJobObject(self.handle, handle):
                raise ProcessBudgetError("PowerShell process isolation failed")
        finally:
            self.api.CloseHandle(handle)
        self._resume(process.pid)

    def _resume(self, pid: int) -> None:
        """Resume the initial thread through the official snapshot and ResumeThread while the process is suspended.

        Because creation is suspended, enumeration cannot race with child creation.
        """

        Entry = type(
            "Entry",
            (ctypes.Structure,),
            {
                "_fields_": [
                    ("size", wintypes.DWORD),
                    ("usage", wintypes.DWORD),
                    ("thread", wintypes.DWORD),
                    ("owner", wintypes.DWORD),
                    ("base", wintypes.LONG),
                    ("delta", wintypes.LONG),
                    ("flags", wintypes.DWORD),
                ]
            },
        )

        snapshot = self.api.CreateToolhelp32Snapshot(4, 0)
        if snapshot == ctypes.c_void_p(-1).value:
            raise ProcessBudgetError("PowerShell process isolation failed")
        try:
            entry = Entry(ctypes.sizeof(Entry))
            more = self.api.Thread32First(snapshot, ctypes.byref(entry))
            while more:
                if entry.owner == pid:
                    thread = self.api.OpenThread(2, False, entry.thread)
                    if not thread:
                        break
                    try:
                        if self.api.ResumeThread(thread) != 0xFFFFFFFF:
                            return
                    finally:
                        self.api.CloseHandle(thread)
                    break
                more = self.api.Thread32Next(snapshot, ctypes.byref(entry))
        finally:
            self.api.CloseHandle(snapshot)
        raise ProcessBudgetError("PowerShell process isolation failed")

    def terminate(self) -> None:
        """Terminate surviving Job members and retain the handle until the active count reaches zero.

        The members covered here survive after the parent exits; retaining the handle avoids mistaking asynchronous
        termination for completed reaping.
        """
        if self.handle and not self.api.TerminateJobObject(self.handle, 1):
            raise ProcessBudgetError("PowerShell process isolation failed")

    def active(self) -> int:
        """Read the official Job accounting structure and reject cleanup success when the active count cannot be read.

        Parsing results are not published while descendants still hold files.
        """
        accounting = type(
            "Accounting",
            (ctypes.Structure,),
            {
                "_fields_": [
                    ("times", ctypes.c_int64 * 4),
                    ("faults", wintypes.DWORD),
                    ("total", wintypes.DWORD),
                    ("active", wintypes.DWORD),
                    ("terminated", wintypes.DWORD),
                ]
            },
        )()
        if not self.api.QueryInformationJobObject(
            self.handle, 1, ctypes.byref(accounting), ctypes.sizeof(accounting), None
        ):
            raise ProcessBudgetError("PowerShell process isolation failed")
        return int(accounting.active)

    def close(self) -> None:
        """Close the KILL_ON_JOB_CLOSE handle so remaining members cannot survive without waiting for EOF.

        Closing reads no output and does not wait for any inherited file handle to produce EOF.
        """
        if self.handle:
            self.api.CloseHandle(self.handle)
            self.handle = None


def _posix_group_active(pgid: int, directory: Path, deadline: float) -> bool:
    """Distinguish live POSIX group members from zombies that no longer hold file handles.

    The system process list is read under a fixed budget, and the query shares the same deadline.
    """
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    with (directory / "group-state").open("w+b") as state:
        result = subprocess.run(
            ["/bin/ps", "-axo", "pgid=,stat="],
            stdout=state,
            stderr=subprocess.DEVNULL,
            timeout=max(0, deadline - time.monotonic()),
            check=False,
        )
        state.seek(0)
        raw = state.read(1024 * 1024 + 1)
    if result.returncode or len(raw) > 1024 * 1024:
        raise ProcessBudgetError("PowerShell process isolation failed")
    for row in raw.splitlines():
        fields = row.split()
        if len(fields) != 2 or not fields[0].isdigit():
            raise ProcessBudgetError("PowerShell process isolation failed")
        if int(fields[0]) == pgid and not fields[1].startswith(b"Z"):
            return True
    return False


def _stop(
    process: subprocess.Popen[bytes],
    job: WindowsJob | None,
    directory: Path,
    deadline: float,
) -> None:
    """Delete output files only after the direct process exits and no group member remains alive.

    Reaping and parsing share one deadline. If completion cannot be confirmed, retain the temporary directory and fail
    the whole operation.
    """
    try:
        try:
            if job:
                job.terminate()
            else:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        finally:
            if process.poll() is None:
                process.kill()
        process.wait(timeout=max(0, deadline - time.monotonic()))
        while job.active() if job else _posix_group_active(process.pid, directory, deadline):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ProcessBudgetError("PowerShell parser cleanup timeout")
            if not job:
                os.killpg(process.pid, signal.SIGKILL)
            time.sleep(min(0.01, remaining))
    except (OSError, subprocess.TimeoutExpired, ProcessBudgetError):
        raise ProcessBudgetError(
            "PowerShell parser cleanup unconfirmed", cleanup_complete=False
        ) from None
    finally:
        if job:
            job.close()


def _launch(
    arguments: list[str], stdout: Any, stderr: Any, windows: bool
) -> subprocess.Popen[bytes]:
    """Transfer process ownership explicitly and make the Windows suspended flag effective before code runs.

    The Popen context must not perform an implicit unbounded wait.
    """
    return subprocess.Popen(
        arguments,
        stdin=subprocess.DEVNULL,
        stdout=stdout,
        stderr=stderr,
        start_new_session=not windows,
        creationflags=4 if windows else 0,
    )


def run_parser(arguments: list[str], directory: Path, timeout: float, limit: int) -> bytes:
    """Share a monotonic deadline across launch, output, and reaping, with fixed caps for file output.

    Reading from ordinary files eliminates pipe threads and implicit waits on context exit.
    """
    deadline = time.monotonic() + timeout
    reserve = min(0.25, timeout / 10)
    job = WindowsJob() if os.name == "nt" else None
    process: subprocess.Popen[bytes] | None = None
    stopped = False
    try:
        with (
            (directory / "stdout").open("w+b") as stdout,
            (directory / "stderr").open("w+b") as stderr,
        ):
            if time.monotonic() + 0.005 >= deadline:
                raise ProcessBudgetError("PowerShell parser timeout")
            process = _launch(arguments, stdout, stderr, job is not None)
            if job:
                job.attach(process)
            while True:
                if (
                    os.fstat(stdout.fileno()).st_size > limit
                    or os.fstat(stderr.fileno()).st_size > limit
                ):
                    raise ProcessBudgetError("PowerShell output budget exceeded")
                remaining = deadline - reserve - time.monotonic()
                if remaining <= 0:
                    raise ProcessBudgetError("PowerShell parser timeout")
                if process.poll() is not None:
                    break
                time.sleep(min(0.01, remaining))
            stopped = True
            _stop(process, job, directory, deadline)
            stdout.seek(0)
            stderr.seek(0)
            output, errors = stdout.read(limit + 1), stderr.read(limit + 1)
            if len(output) > limit or len(errors) > limit:
                raise ProcessBudgetError("PowerShell output budget exceeded")
            if time.monotonic() >= deadline:
                raise ProcessBudgetError("PowerShell parser timeout")
            if process.returncode or errors:
                raise ProcessBudgetError("PowerShell parser failed")
            return output
    finally:
        if process and not stopped:
            stopped = True
            _stop(process, job, directory, deadline)
        elif job:
            job.close()
