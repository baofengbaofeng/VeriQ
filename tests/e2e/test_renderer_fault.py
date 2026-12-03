"""Local tests verify pidfd's real exit semantics and rejection boundaries using only idle subprocesses they create.

They never disguise an ordinary process as an accepted Electron; recovery after an actual UI fault, continuous Agent
operation, and business stop are still proven by the full CI scenario.
"""

from collections.abc import Iterator
from contextlib import contextmanager
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import renderer_fault
from pidfd import open_pidfd, send_pidfd_signal


@contextmanager
def _owned_child_fixture() -> Iterator[tuple[Path, subprocess.Popen[bytes]]]:
    """Keep a placeholder file and a self-created idle subprocess within the same test case.

    Identity reads or assertion exceptions also terminate the subprocess before cleaning the directory.

    The case asserts pidfd delivery and exit results independently; termination signals from cleanup only
    reclaim resources.
    """
    with tempfile.TemporaryDirectory(prefix="veriq-renderer-fault-") as directory:
        electron = Path(directory) / "electron"
        electron.write_bytes(b"test identity placeholder, not executable")
        with subprocess.Popen([sys.executable, "-c", "import signal; signal.pause()"]) as child:
            try:
                yield electron, child
            finally:
                if child.poll() is None:
                    child.terminate()
                try:
                    child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=3)
                    raise


class RendererFaultBoundaryTests(unittest.TestCase):
    """Rejection tests set the send function to an inspectable double.

    Real proc/pidfd still reads owned subprocesses; any precondition mismatch must fail before the signal
    boundary, and test cleanup must not stand in for successful fault injection.
    """

    def setUp(self):
        """Each case creates only an idle Python subprocess owned by this test.

        It also creates a non-executable identity placeholder. Real UID and start clock are read as expected values;
        rejection cases then modify expectations item by item and confirm the target is still alive, never using
        the user's existing processes.
        """
        self.electron, self.child = self.enterContext(_owned_child_fixture())
        self.request = {
            "mainPid": os.getpid(),
            "rendererPid": self.child.pid,
            "uid": os.getuid(),
            "mainStart": renderer_fault.identity(os.getpid())["start"],
            "rendererStart": renderer_fault.identity(self.child.pid)["start"],
            "executable": str(self.electron),
        }

    def test_real_pidfd_signal_and_exit_observation(self):
        """Directly verify the kernel pidfd reference points to the process created here.

        It observes SIGKILL exit; this proves only the fault-injection primitive, without bypassing helper identity
        checks or claiming an ordinary subprocess equals an Electron renderer.
        """
        fd = open_pidfd(self.child.pid, 0)
        try:
            renderer_fault.check_fd(fd, self.child.pid)
            send_pidfd_signal(fd, signal.SIGKILL)
            poll = select.poll()
            poll.register(fd, select.POLLIN)
            self.assertTrue(any(flags & select.POLLIN for _, flags in poll.poll(3000)))
            self.assertEqual(self.child.wait(timeout=3), -signal.SIGKILL)
            print(
                f"Owned child pidfd proof: pid={self.child.pid} signal=SIGKILL exit=-9 pidfdPoll=readable",
                flush=True,
            )
            with self.assertRaisesRegex(renderer_fault.FaultRejected, "PIDFD_IDENTITY_MISMATCH"):
                renderer_fault.check_fd(fd, self.child.pid)
        finally:
            os.close(fd)

    def test_owner_start_and_executable_mismatches_never_signal(self):
        """An identical main target, wrong UID, stale start clock, and non-UI executable must all be rejected.

        The send function is never called and the real subprocess stays alive, preventing continued injection
        after a failure.
        """
        cases = [
            ({"mainPid": self.child.pid}, "OWNER_MISMATCH"),
            ({"uid": os.getuid() + 1}, "OWNER_MISMATCH"),
            (
                {"rendererStart": str(int(self.request["rendererStart"]) + 1)},
                "IDENTITY_MISMATCH",
            ),
            (
                {"mainStart": str(int(self.request["mainStart"]) + 1)},
                "IDENTITY_MISMATCH",
            ),
            ({}, "EXECUTABLE_MISMATCH"),
        ]
        for change, code in cases:
            with (
                self.subTest(code=code),
                patch.object(signal, "pidfd_send_signal") as send,
            ):
                with self.assertRaisesRegex(renderer_fault.FaultRejected, code):
                    renderer_fault.inject({**self.request, **change})
                send.assert_not_called()
                self.assertIsNone(self.child.poll())

    def test_ancestry_and_fd_mismatches_never_signal(self):
        """The controlled double lets only rejection paths reach ancestry verification.

        The real subprocess and pidfd are unchanged and the send function is still forbidden; the window role has
        moved to the trusted Electron metrics layer, so the fake executable identity here is not used for success
        or UI recovery claims.
        """
        original_resolve = Path.resolve
        original_identity = renderer_fault.identity

        def resolve(path, *args, **kwargs):
            if str(path).startswith("/proc/") and path.name == "exe":
                return self.electron
            return original_resolve(path, *args, **kwargs)

        def wrong_parent(pid):
            result = original_identity(pid)
            return {**result, "parent": 1} if pid == self.child.pid else result

        with (
            patch.object(Path, "resolve", resolve),
            patch.object(signal, "pidfd_send_signal") as send,
        ):
            with patch.object(renderer_fault, "identity", wrong_parent):
                with self.assertRaisesRegex(renderer_fault.FaultRejected, "ANCESTRY_MISMATCH"):
                    renderer_fault.inject(self.request)
            send.assert_not_called()
        fd = open_pidfd(self.child.pid, 0)
        try:
            with self.assertRaisesRegex(renderer_fault.FaultRejected, "PIDFD_IDENTITY_MISMATCH"):
                renderer_fault.check_fd(fd, os.getpid())
        finally:
            os.close(fd)
        self.assertIsNone(self.child.poll())


if __name__ == "__main__":
    unittest.main()
