"""The target test's last-resort cleanup signals only its own processes, verified by creation identity and user.

Through a stable pidfd, refusing any check-then-kill fallback to numeric PIDs. This tool is invoked only by build
verification; it is neither a Python dependency of the installed Runtime nor a general process-management interface.
"""

import errno
import json
import os
import platform
import select
import signal
import stat
import sys
import time


def exited(handle, timeout_ms):
    """Wait for the kernel to report termination on the same process handle without looking the target up again by.

    Numeric PID; even after the process exits or its number is reused, the handle never points at a replacement.
    Exceptional polling states must fail closed, and an unreadable process path must not be guessed to mean the stop has
    completed.
    """
    poller = select.poll()
    poller.register(handle, select.POLLIN | select.POLLHUP)
    events = poller.poll(max(0, timeout_ms))
    if not events:
        return False
    if any(flags & (select.POLLIN | select.POLLHUP) for _, flags in events):
        return True
    raise RuntimeError("VAULT_PIDFD_POLL_FAILED")


def cleanup(owner, deadline):
    """Open the pidfd first, then verify the registered start time, executable, and all user identities.

    After verification, signaling always uses that handle rather than the original PID. An identity mismatch never sends
    a signal, and the whole batch is also bounded by a common deadline so multiple abnormal processes cannot stall
    cleanup or hide an unconfirmed exit.
    """
    if set(owner) != {"pid", "uid", "start", "executable"}:
        raise RuntimeError("VAULT_PIDFD_OWNER_INVALID")
    pid = owner.get("pid")
    if type(pid) is not int or pid <= 0 or pid == os.getpid():
        raise RuntimeError("VAULT_PIDFD_PID_INVALID")
    if (
        type(owner.get("uid")) is not int
        or owner["uid"] != os.geteuid()
        or not isinstance(owner.get("start"), str)
        or not owner["start"].isdigit()
        or not isinstance(owner.get("executable"), str)
        or not owner["executable"].startswith("/")
        or len(owner["executable"]) > 4096
    ):
        raise RuntimeError("VAULT_PIDFD_OWNER_INVALID")
    result = dict(owner, state="unconfirmed", signals=[])
    try:
        handle = os.pidfd_open(pid, 0)
    except ProcessLookupError:
        return dict(result, state="absent-before-open")
    try:
        if exited(handle, 0):
            return dict(result, state="exited", exitObservedBy="pidfd_poll")
        try:
            with open(f"/proc/{pid}/stat", encoding="utf8") as source:
                value = source.read(8192)
            fields = value[value.rfind(")") + 2 :].split()
            if fields[19] != owner["start"]:
                return dict(result, state="replaced")
            with open(f"/proc/{pid}/status", encoding="utf8") as source:
                status = source.read(16384)
            uid_line = next(line for line in status.splitlines() if line.startswith("Uid:"))
            uids = [int(value) for value in uid_line.split()[1:]]
            if len(uids) != 4 or any(uid != owner["uid"] for uid in uids):
                raise RuntimeError("VAULT_PIDFD_UID_MISMATCH")
            if os.readlink(f"/proc/{pid}/exe") != owner["executable"]:
                raise RuntimeError("VAULT_PIDFD_EXECUTABLE_MISMATCH")
        except OSError as error:
            if error.errno in (errno.ENOENT, errno.ESRCH) and exited(handle, 0):
                return dict(result, state="exited", exitObservedBy="pidfd_poll")
            raise
        if exited(handle, 0):
            return dict(result, state="exited", exitObservedBy="pidfd_poll")
        if time.monotonic() >= deadline:
            raise RuntimeError("VAULT_PIDFD_BATCH_DEADLINE")
        result["signalMechanism"] = "pidfd_send_signal"
        try:
            for item in (signal.SIGCONT, signal.SIGTERM):
                signal.pidfd_send_signal(handle, item)
                result["signals"].append(item.name)
            if not exited(handle, min(1500, int((deadline - time.monotonic()) * 1000))):
                signal.pidfd_send_signal(handle, signal.SIGKILL)
                result["signals"].append("SIGKILL")
                if not exited(handle, min(1000, int((deadline - time.monotonic()) * 1000))):
                    return result
        except ProcessLookupError:
            if not exited(handle, 0):
                return result
        return dict(result, state="exited", exitObservedBy="pidfd_poll")
    finally:
        os.close(handle)


def main():
    """The register file is opened in a way that refuses symbolic links and is checked for owner, private permissions.

    Size; one read snapshot bounds the number of processes and directories. When pidfd support is missing or an identity
    is incomplete, the tool only reports failure: it never falls back to numeric signals and never authorizes deleting a
    directory that a process may still be using.
    """
    supported = hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")
    result = {
        "registryPresent": False,
        "ownedRoots": [],
        "observations": [],
        "errors": [],
        "pidfd": {
            "supported": supported,
            "python": sys.version,
            "kernel": platform.release(),
            "tool": sys.executable,
            "uid": os.geteuid(),
            "batchDeadlineMs": 25000,
            "termWaitMs": 1500,
            "killWaitMs": 1000,
        },
    }
    if len(sys.argv) != 2:
        result["errors"].append("VAULT_PIDFD_ARGUMENT_INVALID")
        return result
    try:
        descriptor = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return result
    try:
        info = os.fstat(descriptor)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.geteuid()
            or info.st_mode & 0o077
            or info.st_size > 65536
        ):
            raise RuntimeError("VAULT_PIDFD_REGISTRY_INVALID")
        with os.fdopen(descriptor, "r", encoding="utf8", closefd=False) as source:
            registry = json.loads(source.read(65537))
        roots, owners = registry["roots"], registry["processes"]
        if (
            not isinstance(roots, list)
            or len(roots) > 8
            or any(not isinstance(path, str) or len(path) > 4096 for path in roots)
            or not isinstance(owners, list)
            or len(owners) > 32
            or any(not isinstance(owner, dict) for owner in owners)
        ):
            raise RuntimeError("VAULT_PIDFD_REGISTRY_INVALID")
        result["registryPresent"] = True
        result["ownedRoots"] = roots
        if registry.get("identityIncomplete"):
            result["errors"].append("VAULT_PIDFD_IDENTITY_INCOMPLETE")
        if not supported:
            result["errors"].append("VAULT_PIDFD_UNSUPPORTED")
            return result
        deadline = time.monotonic() + 25
        for owner in reversed(owners):
            try:
                observation = cleanup(owner, deadline)
                result["observations"].append(observation)
                if observation["state"] == "unconfirmed":
                    result["errors"].append("VAULT_PIDFD_EXIT_UNCONFIRMED")
            except OSError as error:
                result["errors"].append(f"VAULT_PIDFD_OS_ERROR_{error.errno}")
            except (RuntimeError, ValueError, IndexError, StopIteration):
                result["errors"].append("VAULT_PIDFD_IDENTITY_OR_STATE_INVALID")
    finally:
        os.close(descriptor)
    return result


try:
    outcome = main()
except (OSError, ValueError, RuntimeError, KeyError, TypeError):
    outcome = {
        "registryPresent": False,
        "ownedRoots": [],
        "observations": [],
        "errors": ["VAULT_PIDFD_HELPER_FAILED"],
        "pidfd": {"supported": False},
    }
sys.stdout.write(json.dumps(outcome, ensure_ascii=True) + "\n")
