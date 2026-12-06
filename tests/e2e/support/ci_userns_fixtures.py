"""Reusable assertions for controlled browser identity and policy lifecycle fixtures."""

import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import ci_userns


class PolicyFixture(unittest.TestCase):
    """Provide the same host boundary checks to desktop, server and Web workflow tests."""

    @staticmethod
    def _browser_version_probe():
        """Record the command selected for the pinned browser without executing host programs."""
        return patch.object(
            ci_userns,
            "invoke",
            return_value=ci_userns.subprocess.CompletedProcess([], 0, "Chromium 158.0.8127.18", ""),
        )

    @staticmethod
    def _supported_host(profiles):
        """Return a fresh host snapshot for controlled profile installation tests."""
        return {
            "limits": {
                "apparmor_restrict_unprivileged_userns": "1",
                "unprivileged_userns_clone": "1",
                "max_user_namespaces": "1000",
            },
            "apparmorEnabled": "Y",
            "label": "unconfined",
            "profiles": profiles,
        }

    def _check_locked_browser_roles_without_electron(self, purpose, roles=("shell", "chrome")):
        """A browser purpose authorizes only its fixed Playwright distribution roles and never reads unused Electron.

        It still checks file digests, execute permissions, and ownership; version probing uses controlled output
        only at the external-command boundary, avoiding launching a local browser.
        """
        with tempfile.TemporaryDirectory(prefix="veriq-server-binaries-") as directory:
            root = Path(directory).resolve()
            evidence = root / "evidence"
            evidence.mkdir()
            browsers = root / ".superpowers/cache/playwright"
            browsers_by_role = {
                "chrome": browsers / "chromium-1254/chrome-linux64/chrome",
                "shell": browsers
                / "chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell",
            }
            for path in browsers_by_role.values():
                path.parent.mkdir(parents=True)
                path.write_bytes(path.name.encode())
                path.chmod(0o755)
            reported = "Chromium 158.0.8127.18"

            def version(_evidence, arguments):
                """The version double accepts only temporary browser paths for roles known to this purpose.

                Other version commands fail this test directly.
                """
                self.assertIn(
                    arguments,
                    [[str(browsers_by_role[role]), "--version"] for role in roles],
                )
                return ci_userns.subprocess.CompletedProcess(arguments, 0, reported, "")

            with (
                patch.dict(
                    os.environ,
                    {
                        "PLAYWRIGHT_BROWSERS_PATH": str(browsers),
                        "VERIQ_TEST_HEADED_BROWSER": str(browsers_by_role["chrome"]),
                    },
                    clear=True,
                ),
                patch.object(
                    ci_userns,
                    "cookie_electron",
                    side_effect=AssertionError("Electron accessed"),
                ),
                patch.object(ci_userns, "invoke", version),
            ):
                result = ci_userns.binaries(root, evidence, purpose)
                self.assertEqual(set(result), set(roles))
                for role in roles:
                    self.assertEqual(result[role]["realpath"], str(browsers_by_role[role]))
                self.assertEqual(result["chrome"]["sha256"], hashlib.sha256(b"chrome").hexdigest())
                reported = "Chromium 159.0.0.0"
                with self.assertRaisesRegex(ValueError, "CI_BROWSER_VERSION_MISMATCH"):
                    ci_userns.binaries(root, evidence, purpose)
                reported = "Chromium 158.0.8127.18"
                with patch.dict(
                    os.environ,
                    {"VERIQ_TEST_HEADED_BROWSER": str(browsers_by_role["shell"])},
                ):
                    with self.assertRaisesRegex(ValueError, "CI_BINARY_PATH_MISMATCH"):
                        ci_userns.binaries(root, evidence, purpose)
                owner = os.getuid()
                with patch.object(ci_userns.os, "getuid", return_value=owner + 1):
                    with self.assertRaisesRegex(ValueError, "CI_BINARY_METADATA_INVALID"):
                        ci_userns.binaries(root, evidence, purpose)
                browsers_by_role["chrome"].chmod(0o644)
                with self.assertRaisesRegex(ValueError, "CI_BINARY_METADATA_INVALID"):
                    ci_userns.binaries(root, evidence, purpose)

    def _check_browser_redirects(self, purpose):
        """For browser purposes, cache, distribution parent, and leaf must not redirect to another binary.

        A same-version symlink redirection is not allowed; the test reads its own files and uses controlled output
        only for the version command, preventing path redirection from gaining policy authorization merely because
        it is still under the source root.
        """
        for location, role in [
            ("cache", "shell"),
            ("parent", "shell"),
            ("leaf", "shell"),
            ("parent", "chrome"),
            ("leaf", "chrome"),
        ]:
            with self.subTest(location=location, role=role):
                with tempfile.TemporaryDirectory(prefix="veriq-server-redirect-") as directory:
                    root = Path(directory).resolve()
                    evidence = root / "evidence"
                    evidence.mkdir()
                    browsers = root / ".superpowers/cache/playwright"
                    paths = {
                        "chrome": browsers / "chromium-1254/chrome-linux64/chrome",
                        "shell": browsers
                        / "chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell",
                    }
                    for path in paths.values():
                        path.parent.mkdir(parents=True)
                        path.write_bytes(b"browser")
                        path.chmod(0o755)
                    selected = browsers if location == "cache" else paths[role]
                    if location == "parent":
                        selected = selected.parent
                    target = root / "redirected"
                    selected.rename(target)
                    selected.symlink_to(target, target_is_directory=location != "leaf")
                    with (
                        patch.dict(
                            os.environ,
                            {
                                "PLAYWRIGHT_BROWSERS_PATH": str(browsers),
                                "VERIQ_TEST_HEADED_BROWSER": str(paths["chrome"].resolve()),
                            },
                            clear=True,
                        ),
                        self._browser_version_probe(),
                    ):
                        if purpose == "web" and role == "shell" and location != "cache":
                            self.assertEqual(
                                list(ci_userns.binaries(root, evidence, purpose)),
                                ["chrome"],
                            )
                        else:
                            with self.assertRaisesRegex(
                                ValueError, "CI_(BINARY_PATH|BROWSER_ROOT)_MISMATCH"
                            ):
                                ci_userns.binaries(root, evidence, purpose)

    def _check_missing_state_cleanup(self, purpose, role="shell"):
        """A missing intent state must not directly declare not-installed.

        First read-only verify this purpose's exact kernel names and files are absent; loaded members or
        dangling-link residue fail hard and remain, and a missing state must not unload unknown policies or
        delete files.
        """
        stem = f"{ci_userns.purpose_spec(purpose)['stem']}-12345-2"
        for residue in ("none", "loaded", "file", "dangling"):
            with self.subTest(residue=residue):
                with tempfile.TemporaryDirectory(prefix="veriq-no-state-") as directory:
                    evidence = Path(directory)
                    target = Path("/etc/apparmor.d") / f"{stem}-{role}"
                    observed = {
                        "profiles": [f"{stem}-{role} (unconfined)"] if residue == "loaded" else []
                    }
                    original = os.path.lexists

                    def exists(
                        path,
                        bound_target=target,
                        bound_residue=residue,
                        bound_exists=original,
                    ):
                        """Simulate existence only for this purpose's exact file or dangling link.

                        Other paths use the real filesystem, not widening cleanup visibility.
                        """
                        return (
                            True
                            if Path(path) == bound_target and bound_residue in ("file", "dangling")
                            else bound_exists(path)
                        )

                    with (
                        patch.object(ci_userns, "snapshot", return_value=observed) as snapshot,
                        patch.object(ci_userns.os.path, "lexists", exists),
                        patch.object(ci_userns, "invoke") as invoke,
                    ):
                        if residue == "none":
                            ci_userns.cleanup(evidence, stem, purpose)
                            self.assertEqual(
                                json.loads((evidence / "userns-cleanup.json").read_bytes())[
                                    "status"
                                ],
                                "NOT_INSTALLED",
                            )
                        else:
                            with self.assertRaisesRegex(
                                ValueError, "CI_PROFILE_STATE_MISSING_WITH_RESIDUE"
                            ):
                                ci_userns.cleanup(evidence, stem, purpose)
                        snapshot.assert_called_once_with(evidence)
                        invoke.assert_not_called()

    def _check_prepare_partial_failure(self, purpose, kinds=("shell", "chrome")):
        """The server's second install and Web's single-role load-receipt failures both keep real intent.

        Cleanup can therefore reclaim actually loaded members; controlled commands affect only the test set and
        touch no real system policy or other acceptance purpose.
        """
        stem = f"{ci_userns.purpose_spec(purpose)['stem']}-12345-2"
        baseline = self._supported_host(["unrelated (enforce)"])
        first = f"{stem}-{kinds[0]}"
        files, loaded = set(), set()
        selected = {kind: {"realpath": f"/job/{kind}"} for kind in kinds}
        with tempfile.TemporaryDirectory(prefix="veriq-server-partial-") as directory:
            evidence = Path(directory)

            def observe(_evidence):
                """The controlled snapshot merges only members actually updated by the simulated commands.

                A command returning success is not automatically treated as completed policy load or unload.
                """
                return {
                    **baseline,
                    "profiles": sorted(
                        baseline["profiles"] + [name + " (unconfined)" for name in loaded]
                    ),
                }

            def command(_evidence, arguments):
                """Accept only install and cleanup for the current purpose's fixed names.

                Simulate the server's second install failure or Web's post-load failure status.
                """
                if arguments == ["/usr/sbin/apparmor_parser", "--help"]:
                    return ci_userns.subprocess.CompletedProcess(arguments, 0, "--skip-cache", "")
                name = Path(arguments[-1]).name
                self.assertIn(name, {f"{stem}-{kind}" for kind in kinds})
                if arguments[2] == "install":
                    if name != first:
                        raise RuntimeError("CONTROLLED_PREPARE_FAILURE")
                    files.add(name)
                elif arguments[2] == "rm":
                    files.remove(name)
                elif "-a" in arguments:
                    loaded.add(name)
                    if purpose == "web":
                        raise RuntimeError("CONTROLLED_PREPARE_FAILURE")
                elif "-R" in arguments:
                    loaded.remove(name)
                else:
                    self.fail("unexpected host command")
                return ci_userns.subprocess.CompletedProcess(arguments, 0, "", "")

            with (
                patch.object(ci_userns, "snapshot", observe),
                patch.object(ci_userns, "binaries", return_value=selected) as binaries,
                patch.object(ci_userns, "invoke", command),
                patch.object(ci_userns, "owned_file", lambda path, _text: path.name in files),
            ):
                with self.assertRaisesRegex(RuntimeError, "CONTROLLED_PREPARE_FAILURE"):
                    ci_userns.prepare(evidence, evidence, stem, purpose)
                binaries.assert_called_once_with(evidence, evidence, purpose)
                state = json.loads((evidence / "userns-state.json").read_bytes())
                self.assertEqual(state["purpose"], purpose)
                self.assertEqual(state["kinds"], list(kinds))
                self.assertEqual(loaded, {first})
                if purpose == "web":
                    self.assertIs(state["owned"][0]["loaded"], False)
                ci_userns.cleanup(evidence, stem, purpose)
            self.assertEqual(files, set())
            self.assertEqual(loaded, set())
            self.assertEqual(
                json.loads((evidence / "userns-cleanup.json").read_bytes())["status"],
                "REMOVED",
            )

    def _cleanup_command(self, names, files, loaded, failure):
        """Capture the commands issued for controlled owned files and loaded profiles."""
        commands = []

        def command(_evidence, arguments):
            """The command boundary records the exact targets production logic selected.

            It updates only test-owned sets to represent success or controlled unload failure. It never runs
            sudo and never installs, unloads, or deletes any AppArmor policy on the real system.
            """
            commands.append(arguments)
            name = Path(arguments[-1]).name
            self.assertIn(name, names)
            self.assertEqual(Path(arguments[-1]).parent, Path("/etc/apparmor.d"))
            if arguments[2] == "/usr/sbin/apparmor_parser":
                self.assertEqual(arguments[3:5], ["--skip-cache", "-R"])
                if failure == "unload":
                    raise RuntimeError("CONTROLLED_UNLOAD_FAILURE")
                if failure != "confirmation":
                    loaded.remove(name)
            else:
                self.assertEqual(arguments[2:4], ["rm", "--"])
                files.remove(name)

        return command, commands

    def _check_partial_cleanup(
        self, fail, purpose="desktop", unconfirmed=False, external_mode=False
    ):
        """Each drill creates an independent policy directory and loaded set.

        It records the targets actually selected by that run's commands and verifies the post-unload kernel view.
        """
        stem = f"{ci_userns.purpose_spec(purpose)['stem']}-99999999999999-1"
        kinds = {
            "desktop": ("electron", "shell", "chrome"),
            "server": ("shell", "chrome"),
            "web": ("chrome",),
        }[purpose]
        baseline = {
            "limits": {"restriction": "1"},
            "apparmorEnabled": "Y",
            "label": "unconfined",
            "profiles": [
                "unrelated (enforce)",
                "veriq-t19-12345-2-electron (unconfined)",
            ],
        }
        with tempfile.TemporaryDirectory(prefix="veriq-policy-cleanup-") as directory:
            evidence = Path(directory)
            loaded = {f"{stem}-{kinds[0]}"}
            files = {f"{stem}-{kind}" for kind in kinds[:2]}
            (evidence / "userns-state.json").write_text(
                json.dumps(
                    {
                        "stem": stem,
                        "purpose": purpose,
                        "kinds": list(kinds),
                        "before": baseline,
                        "parser": "/usr/sbin/apparmor_parser",
                        "binaries": {kind: {"realpath": f"/job/{kind}"} for kind in kinds},
                    }
                )
            )

            def observe(_evidence):
                """This double reports only the current controlled set and unchanged limits, not a faked kernel state.

                Whether an unload command touches unrelated names is decided by the command record and
                fixed-argument assertions below, and the final failure is still raised by production cleanup logic.
                """
                return {
                    **baseline,
                    "profiles": [
                        (
                            line.replace("unrelated (enforce)", "unrelated (complain)")
                            if external_mode
                            else line
                        )
                        for line in baseline["profiles"]
                    ]
                    + [name + " (unconfined)" for name in sorted(loaded)],
                }

            command, commands = self._cleanup_command(
                {f"{stem}-{kind}" for kind in kinds},
                files,
                loaded,
                "unload" if fail else "confirmation" if unconfirmed else None,
            )
            with (
                patch.object(ci_userns, "snapshot", observe),
                patch.object(ci_userns, "invoke", command),
                patch.object(ci_userns, "owned_file", lambda path, _text: path.name in files),
            ):
                if fail or unconfirmed or external_mode:
                    with self.assertRaisesRegex(ValueError, "CI_PROFILE_CLEANUP_FAILED"):
                        if purpose == "desktop":
                            ci_userns.cleanup(evidence, stem)
                        else:
                            ci_userns.cleanup(evidence, stem, purpose)
                else:
                    if purpose == "desktop":
                        ci_userns.cleanup(evidence, stem)
                    else:
                        ci_userns.cleanup(evidence, stem, purpose)
            self._assert_cleanup_record(evidence, fail or unconfirmed, external_mode)
            self.assertEqual(loaded, {f"{stem}-{kinds[0]}"} if fail or unconfirmed else set())
            self.assertEqual(files, loaded)
            self.assertEqual(len(commands), len(kinds[1:2]) + (1 if fail or unconfirmed else 2))

    def _assert_cleanup_record(self, evidence, failed_unload, external_mode):
        """Verify that the persisted status describes every simulated cleanup outcome."""
        result = json.loads((evidence / "userns-cleanup.json").read_bytes())
        self.assertIs(result["globalRestrictionsUnchanged"], True)
        self.assertEqual(
            result["status"],
            "FAILED" if failed_unload or external_mode else "REMOVED",
        )
        self.assertEqual(
            result["otherProfilesUnchanged"],
            not (external_mode or failed_unload),
        )
