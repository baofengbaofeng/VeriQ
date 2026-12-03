"""This helper becomes a subreaper only inside a one-shot Linux test process.

The Node driver still retains the real CLI ChildProcess; the helper only confirms that the orphaned test object is still
alive and ends it through a pidfd with actual reclamation, without changing host or product process policy.

The driver stdout passes only fixed structural facts and this test's child object number, not argv, environment, or raw
logs. The success path first confirms the driver exited, then checks the exact test object adopted by this process,
avoiding treating a different process as the held object. The exception path reclaims only its own children with
waitpid, at most three objects, and an unknown handle waits for an independent watchdog to finish. Test children also
have an independent short self-exit watchdog, preventing a permanent leftover process if the test driver crashes.
"""

import ctypes
import json
import os
import signal
import subprocess
import sys
import time


def finish_owned() -> None:
    """Exception cleanup uses waitpid only to wait for the helper's own real children.

    An unknown identity is not signaled but waits for the test child's independent watchdog. The deadline and object
    count together bound the reclamation scope, without relying on the system process table or bare-PID guesses.

    A real exit returned by waitpid is cleanup evidence; a signal function returning or a pidfd opening successfully is
    not equivalent to exit.
    """
    deadline = time.monotonic() + 12
    count = 0
    while True:
        try:
            waited, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if waited:
            count += 1
            if count > 3:
                raise RuntimeError("OWNER_CHILD_LIMIT")
        if time.monotonic() > deadline:
            raise RuntimeError("OWNER_CLEANUP_TIMEOUT")
        if not waited:
            time.sleep(0.01)


libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), "SUBREAPER_UNAVAILABLE")
driver = None
try:
    driver = subprocess.Popen(
        sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    stdout, stderr = driver.communicate(timeout=8)
    if driver.returncode != 0:
        raise RuntimeError("OWNER_DRIVER_FAILED")
    result = json.loads(stdout)
    target = result["fixturePid"]
    if result["cliCode"] != 73 or result["verified"] is not False:
        raise RuntimeError("OWNER_FACTS_INVALID")
    handle = os.pidfd_open(target)
    try:
        waited, _ = os.waitpid(target, os.WNOHANG)
        if waited != 0:
            raise RuntimeError("FIXTURE_NOT_ALIVE_AFTER_CLI_EXIT")
        signal.pidfd_send_signal(handle, signal.SIGTERM)
        waited, status = os.waitpid(target, 0)
        if waited != target or not os.WIFSIGNALED(status) or os.WTERMSIG(status) != signal.SIGTERM:
            raise RuntimeError("FIXTURE_EXIT_NOT_OBSERVED")
    finally:
        os.close(handle)
    print(json.dumps({"cliCode": 73, "verified": False, "aliveAfterCliExit": True, "reaped": True}))
finally:
    if driver is not None and driver.poll() is None:
        driver.kill()
        driver.wait(timeout=3)
    finish_owned()
