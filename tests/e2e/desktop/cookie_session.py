"""Cookie target acceptance creates a synthetic Secret Service with a non-empty password.

It runs only inside its own D-Bus and XDG directories; the normal HOME keeps its original value and user services
are not activated. New processes are cleaned up using real pidfd and creation-identity constraints, and
passwords go only through stdin, never entering logs or command lines.
"""

import json
import os
from pathlib import Path
import secrets
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from typing import Any

from pidfd import open_pidfd, send_pidfd_signal


def identity(pid: int) -> dict[str, Any]:
    """Creation identity includes kernel start time, actual executable path, and real UID, verified with the held pidfd.

    The PID number and process name alone cannot authorize termination; target exit or PID reuse makes later
    checks reject it or record that the original process is already gone.
    """
    root = Path(f"/proc/{pid}")
    status = (root / "status").read_text()
    uid = next(line.split()[1] for line in status.splitlines() if line.startswith("Uid:"))
    value = (root / "stat").read_text()
    return {
        "pid": pid,
        "start": value[value.rindex(")") + 2 :].split()[19],
        "executable": str((root / "exe").resolve(strict=True)),
        "uid": int(uid),
    }


class OwnedProcess:
    """The fixture obtains a real kernel pidfd from a Popen it created directly.

    It records identity before allowing a stop; standard output is used only to read a bounded bus address,
    service stderr is not stored to avoid leaking provider information, and GUI commands keep the original
    workflow's log output.
    """

    def __init__(self, arguments: list[str], environment: dict[str, str], inherit: bool = False):
        """If creation fails or identity capture is interrupted, immediately reclaim the child this Popen truly owns.

        Do not build fallback authorization for an unknown PID; the normal path holds the pidfd until the actual wait
        completes, so ordinary cleanup and timeout escalation always target the same creation.
        """
        # Ownership spans the GUI session, and stop waits on the verified pidfd before closing the pipes.
        self.process = subprocess.Popen(  # pylint: disable=consider-using-with
            arguments,
            env=environment,
            stdin=subprocess.PIPE,
            stdout=None if inherit else subprocess.PIPE,
            stderr=None if inherit else subprocess.DEVNULL,
        )
        self.descriptor = None
        try:
            self.descriptor = open_pidfd(self.process.pid)
            self.identity = identity(self.process.pid)
            if self.identity["uid"] != os.getuid():
                raise ValueError("COOKIE_FIXTURE_OWNER_INVALID")
        except BaseException:
            self.process.kill()
            self.process.wait(timeout=3)
            self.close()
            raise

    def line(self, timeout: float) -> str:
        """Read one line byte by byte from the actual new service pipe, bounding total size and a single deadline.

        Do not rely on fixed sleeps to guess startup; timeout, oversize, or early EOF all remain failures, and
        an empty address or startup diagnostic is not treated as a usable private bus.
        """
        deadline = time.monotonic() + timeout
        output = bytearray()
        stream = self.process.stdout
        if stream is None:
            raise ValueError("COOKIE_FIXTURE_PIPE_REQUIRED")
        while len(output) < 4096:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([stream], [], [], remaining)[0]:
                raise TimeoutError("COOKIE_FIXTURE_READY_TIMEOUT")
            part = os.read(stream.fileno(), 1)
            if part == b"\n":
                return output.decode("utf8")
            if not part:
                raise ValueError("COOKIE_FIXTURE_EARLY_EXIT")
            output.extend(part)
        raise ValueError("COOKIE_FIXTURE_OUTPUT_LIMIT")

    def record(self) -> dict[str, Any]:
        """Evidence contains only non-secret kernel identity and real exit status.

        It excludes stdin, passwords, Cookies, or raw service exceptions; these records let always-cleanup
        recheck, and a sent signal must not be recorded as the daemon actually exited.
        """
        return {
            **self.identity,
            "exited": self.process.poll() is not None,
            "code": self.process.returncode,
        }

    def close(self) -> None:
        """Only this object, after a completed wait or failed construction, may release the pidfd and owned pipes.

        Closing never signals a numeric PID; repeated calls are idempotent, avoiding closing a descriptor reused
        by another process when success and failure paths both finish cleanup.
        """
        if self.descriptor is not None:
            os.close(self.descriptor)
            self.descriptor = None
        for stream in [self.process.stdin, self.process.stdout, self.process.stderr]:
            if stream is not None and not stream.closed:
                stream.close()

    def stop(self) -> None:
        """Verify the full creation identity before stopping and signal through the held pidfd.

        The PID is not reinterpreted; after a bounded graceful-exit failure, escalate only the same child. A wait
        timeout still raises, and its temporary directory must not be deleted or an unknown stop reported as
        successful cleanup.
        """
        if self.process.poll() is None:
            if identity(self.process.pid) != self.identity:
                raise ValueError("COOKIE_FIXTURE_IDENTITY_CHANGED")
            send_pidfd_signal(self.descriptor, signal.SIGTERM)
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                send_pidfd_signal(self.descriptor, signal.SIGKILL)
                self.process.wait(timeout=3)
        self.close()


def save(path: Path, value: Any) -> None:
    """Private session evidence is atomically replaced after writing a same-directory temporary file.

    State carries only its own root path and process creation identity; save failures keep propagating and
    trigger finally cleanup, so an incomplete record never becomes authorization to scan or terminate
    arbitrary user services.
    """
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=4) + "\n")
    temporary.replace(path)


def cleanup(evidence: Path) -> None:
    """The workflow's always stage reclaims only the two private services matching this UID, start time, and executable.

    Exit is awaited through a newly acquired and rechecked pidfd; no record means not started, and identity
    change, timeout, or leftover services all keep the failure.
    """
    path = evidence / "cookie-session-ownership.json"
    if not path.exists():
        save(evidence / "cookie-session-always.json", {"started": False, "errors": []})
        return
    record = json.loads(path.read_bytes())
    errors = []
    for expected in reversed(record["services"]):
        descriptor = None
        try:
            try:
                descriptor = open_pidfd(expected["pid"])
            except ProcessLookupError:
                continue
            actual = identity(expected["pid"])
            if actual != {key: expected[key] for key in actual} or actual["uid"] != os.getuid():
                raise ValueError("COOKIE_FIXTURE_IDENTITY_CHANGED")
            send_pidfd_signal(descriptor, signal.SIGTERM)
            if not select.select([descriptor], [], [], 3)[0]:
                send_pidfd_signal(descriptor, signal.SIGKILL)
                if not select.select([descriptor], [], [], 3)[0]:
                    raise TimeoutError("COOKIE_FIXTURE_EXIT_UNCONFIRMED")
        # Always attempt every owned child and include each exception type in the cleanup record.
        except Exception as error:  # pylint: disable=broad-exception-caught
            errors.append(type(error).__name__)
        finally:
            if descriptor is not None:
                os.close(descriptor)
    save(evidence / "cookie-session-always.json", {"started": True, "errors": errors})
    if errors:
        raise ValueError("COOKIE_FIXTURE_CLEANUP_FAILED")


def _session_environment(root: Path) -> dict[str, str]:
    """Configure the private bus and XDG directories while preserving the caller's home."""
    env = dict(os.environ)
    for key, name in [
        ("XDG_DATA_HOME", "data"),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_RUNTIME_DIR", "runtime"),
    ]:
        directory = root / name
        directory.mkdir(mode=0o700)
        env[key] = str(directory)
    control = root / "control"
    control.mkdir(mode=0o700)
    env["XDG_CURRENT_DESKTOP"] = "GNOME"
    config = root / "bus.conf"
    config.write_text(
        (
            f"<busconfig><type>session</type><listen>unix:tmpdir={root / 'runtime'}"
            f'</listen><auth>EXTERNAL</auth><policy context="default"><allow send_destination="*"/><allow '
            f'own="*"/><allow eavesdrop="true"/></policy></busconfig>'
        )
    )
    return env


def _wait_for_unlock(env: dict[str, str], daemon: OwnedProcess) -> None:
    """Wait for the private service to confirm its default collection is unlocked."""
    deadline = time.monotonic() + 10
    while True:
        observed = subprocess.run(
            [
                "/usr/bin/gdbus",
                "call",
                "--session",
                "--dest",
                "org.freedesktop.secrets",
                "--object-path",
                "/org/freedesktop/secrets/aliases/default",
                "--method",
                "org.freedesktop.DBus.Properties.Get",
                "org.freedesktop.Secret.Collection",
                "Locked",
            ],
            env=env,
            capture_output=True,
            timeout=2,
            check=False,
        )
        if observed.returncode == 0 and observed.stdout.strip() == b"(<false>,)":
            break
        if time.monotonic() >= deadline or daemon.process.poll() is not None:
            raise TimeoutError("COOKIE_FIXTURE_UNLOCK_UNCONFIRMED")
        time.sleep(0.025)


def run(evidence: Path, arguments: list[str]) -> int:
    """The official GUI test command inherits the private bus and independent XDG data directories.

    The keyring password is a random non-empty value for this run and is written only to stdin; the actual
    default Collection is verified unlocked before running the original suite, and exit confirms real stops in
    GUI, keyring, bus order while preserving diagnostics.
    """
    root = Path(tempfile.mkdtemp(prefix="veriq-cookie-session-"))
    env = _session_environment(root)
    services = []
    command = None
    failures = []
    ownership = evidence / "cookie-session-ownership.json"
    try:
        bus = OwnedProcess(
            [
                "/usr/bin/dbus-daemon",
                "--nofork",
                "--print-address=1",
                f"--config-file={root / 'bus.conf'}",
            ],
            env,
        )
        services.append(bus)
        save(
            ownership,
            {"root": str(root), "services": [child.record() for child in services]},
        )
        address = bus.line(5)
        if not address.startswith("unix:") or "\n" in address:
            raise ValueError("COOKIE_FIXTURE_BUS_INVALID")
        env["DBUS_SESSION_BUS_ADDRESS"] = address
        daemon = OwnedProcess(
            [
                "/usr/bin/gnome-keyring-daemon",
                "--foreground",
                "--components=secrets",
                f"--control-directory={root / 'control'}",
                "--unlock",
            ],
            env,
        )
        services.append(daemon)
        save(
            ownership,
            {"root": str(root), "services": [child.record() for child in services]},
        )
        daemon.process.stdin.write(secrets.token_urlsafe(32).encode("ascii"))
        daemon.process.stdin.close()
        _wait_for_unlock(env, daemon)
        save(
            evidence / "cookie-session-ready.json",
            {
                "root": str(root),
                "realHomePreserved": env.get("HOME") == os.environ.get("HOME"),
                "privateBus": True,
                "nonemptyPassword": True,
                "defaultCollectionUnlocked": True,
            },
        )
        command = OwnedProcess(arguments, env, inherit=True)
        return command.process.wait(timeout=1200)
    finally:
        for child in ([command] if command else []) + list(reversed(services)):
            try:
                child.stop()
            # Continue stopping the other owned services when one cleanup attempt fails.
            except Exception as error:  # pylint: disable=broad-exception-caught
                failures.append(type(error).__name__)
        save(
            ownership,
            {"root": str(root), "services": [child.record() for child in services]},
        )
        save(
            evidence / "cookie-session-cleanup.json",
            {
                "errors": failures,
                "servicesExited": all(child.process.poll() is not None for child in services),
            },
        )
        if failures:
            raise ValueError("COOKIE_FIXTURE_CLEANUP_FAILED")
        shutil.rmtree(root)


if __name__ == "__main__":
    target = Path(os.environ["VERIQ_DESKTOP_EVIDENCE"]).resolve(strict=True)
    if sys.argv[1:] == ["cleanup"]:
        cleanup(target)
    else:
        if not sys.argv[1:]:
            raise ValueError("COOKIE_FIXTURE_COMMAND_REQUIRED")
        signal.signal(
            signal.SIGTERM,
            lambda _signal, _frame: (_ for _ in ()).throw(
                InterruptedError("COOKIE_FIXTURE_CANCELLED")
            ),
        )
        sys.exit(run(target, sys.argv[1:]))
