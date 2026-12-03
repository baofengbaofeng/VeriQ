"""Private Cookie acceptance session cleanup must be tested with real newly created subprocesses and kernel handles.

A failed confirmation must not terminate an unknown PID as an owned service; these local tests start no keyring,
touch no user session, and do not replace the target Ubuntu's actual encryption and daemon cleanup acceptance.
"""

import os
import signal
import sys
import unittest

from cookie_session import OwnedProcess


class CookieSessionProcessTests(unittest.TestCase):
    """Each test creates one current-Python subprocess waiting on a pipe.

    It observes real exit and recorded identity; finally always reclaims a still-live owned child, and a failed
    test must leave no background task or report a sent termination signal directly as an exit.
    """

    def test_owned_child_cleanup_waits_for_actual_exit(self):
        """After printing ready, the process waits for stdin.

        It stops only when cleanup signals through the bound pidfd; assertions require a real wait result and
        post-close identity record, preventing a sent request or absent same-named process from being mistaken
        for evidence that the current child exited.
        """
        child = OwnedProcess(
            [
                sys.executable,
                "-c",
                "import sys; print('ready', flush=True); sys.stdin.read()",
            ],
            dict(os.environ),
        )
        try:
            self.assertEqual(child.line(5), "ready")
            self.assertIsNone(child.process.poll())
            child.stop()
            self.assertEqual(child.process.returncode, -signal.SIGTERM)
            self.assertTrue(child.record()["exited"])
            child.stop()
        finally:
            child.stop()

    def test_wrong_creation_identity_cannot_authorize_a_signal(self):
        """Even with the current subprocess handle, a wrong creation identity is not silently authorized.

        The test first alters the record deliberately and confirms the process is still alive, then restores it for real
        cleanup, ensuring the rejection path neither kills another PID nor loses its own resources.
        """
        child = OwnedProcess(
            [
                sys.executable,
                "-c",
                "import sys; print('ready', flush=True); sys.stdin.read()",
            ],
            dict(os.environ),
        )
        original = dict(child.identity)
        try:
            self.assertEqual(child.line(5), "ready")
            child.identity["start"] = "invalid"
            with self.assertRaisesRegex(ValueError, "COOKIE_FIXTURE_IDENTITY_CHANGED"):
                child.stop()
            self.assertIsNone(child.process.poll())
        finally:
            child.identity = original
            child.stop()


if __name__ == "__main__":
    unittest.main()
