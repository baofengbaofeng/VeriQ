"""Local tests for the CI policy helper cover only context, exact paths, and controlled cleanup-command boundaries.

They load no AppArmor and write no kernel configuration; real policy capability must be evidenced by a
GitHub-hosted job, and simulated commands only prove that partial failure neither widens cleanup targets nor
swallows errors.
"""

import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import ci_userns


class CiUsernsBoundaryTests(unittest.TestCase):
    """Fixtures use their own temporary files for intent and diagnostics.

    Explicit doubles cover sudo and kernel observation; normal local entry must be rejected before the command
    boundary, so these passes do not mean the host enabled userns or a real browser started successfully.
    """

    def test_local_entry_and_self_hosted_context_are_rejected(self):
        """A normal local entry without the official hosted context must fail before any sudo.

        Self-hosted values and a wrong distribution cannot pass by borrowing a workflow name; the sole success
        branch only computes this job's name and does not install or probe capability.
        """
        environment = {
            "GITHUB_ACTIONS": "true",
            "VERIQ_CI_RUNNER_ENVIRONMENT": "github-hosted",
            "RUNNER_OS": "Linux",
            "GITHUB_JOB": "ubuntu-desktop",
            "GITHUB_WORKFLOW": "Desktop focused verification",
            "GITHUB_RUN_ID": "99999999999999",
            "GITHUB_RUN_ATTEMPT": "1",
        }
        release = {"ID": "ubuntu", "VERSION_ID": "24.04"}
        self.assertEqual(ci_userns.job_identity(environment, release), "veriq-t19-99999999999999-1")
        for key, value in [
            ("VERIQ_CI_RUNNER_ENVIRONMENT", "self-hosted"),
            ("GITHUB_ACTIONS", "false"),
            ("GITHUB_RUN_ID", "../other"),
        ]:
            with self.assertRaises(ValueError):
                ci_userns.job_identity({**environment, key: value}, release)
        with self.assertRaisesRegex(ValueError, "CI_UBUNTU_2404_REQUIRED"):
            ci_userns.job_identity(environment, {"ID": "debian", "VERSION_ID": "13"})
        with (
            patch.dict(os.environ, {}, clear=True),
            patch.object(ci_userns.platform, "freedesktop_os_release", return_value=release),
            patch.object(ci_userns, "invoke") as command,
        ):
            with self.assertRaisesRegex(ValueError, "CI_HOSTED_CONTEXT_REQUIRED"):
                ci_userns.main()
            command.assert_not_called()

    def test_source_bound_evidence_is_accepted_before_policy_dispatch(self):
        """The current source SHA must select the sole T20 evidence directory.

        The full entry dispatches policy preparation only after passing the path boundary; the test replaces the
        real policy function and asserts no external command runs, proving only the parameter-authorization
        boundary, not local policy or GUI.
        """
        with tempfile.TemporaryDirectory(prefix="veriq-ci-evidence-") as directory:
            root = Path(directory).resolve()
            source = "a" * 40
            evidence = root / f".superpowers/sdd/veriq-1/evidence/t20/desktop-{source}"
            evidence.mkdir(parents=True)
            with (
                patch.dict(
                    os.environ,
                    {
                        "GITHUB_WORKSPACE": str(root),
                        "GITHUB_SHA": source,
                        "VERIQ_DESKTOP_EVIDENCE": str(evidence),
                    },
                    clear=True,
                ),
                patch.object(ci_userns, "__file__", str(root / "tests/e2e/support/ci_userns.py")),
                patch.object(ci_userns, "job_identity", return_value="veriq-t19-123-1"),
                patch.object(
                    ci_userns.platform,
                    "freedesktop_os_release",
                    return_value={"ID": "ubuntu", "VERSION_ID": "24.04"},
                ),
                patch.object(ci_userns.os, "geteuid", return_value=1000),
                patch.object(ci_userns.sys, "argv", ["ci_userns.py", "prepare"]),
                patch.object(ci_userns, "prepare") as prepare,
                patch.object(ci_userns, "invoke") as invoke,
            ):
                ci_userns.main()
                prepare.assert_called_once_with(root, evidence, "veriq-t19-123-1")
                invoke.assert_not_called()

    def test_evidence_rejects_wrong_sha_legacy_path_and_symlinks(self):
        """Evidence boundaries reject incomplete or wrong source SHAs and historical T19 directories.

        Parent jumps and symlinks are also rejected; the temporary directory holds only empty folders owned by
        this test, and all failure assertions occur in pure path functions without reading or modifying system
        policy.
        """
        with tempfile.TemporaryDirectory(prefix="veriq-ci-boundary-") as directory:
            root = Path(directory).resolve()
            source = "a" * 40
            evidence = root / f".superpowers/sdd/veriq-1/evidence/t20/desktop-{source}"
            evidence.mkdir(parents=True)
            environment = {
                "GITHUB_SHA": source,
                "VERIQ_DESKTOP_EVIDENCE": str(evidence),
            }
            self.assertEqual(ci_userns.evidence_path(root, environment), evidence)
            for source_value in ["", "a" * 39, "A" * 40, "../candidate", "b" * 40]:
                with self.subTest(source=source_value), self.assertRaises(ValueError):
                    ci_userns.evidence_path(root, {**environment, "GITHUB_SHA": source_value})
            for path in [
                str(root / ".superpowers/sdd/veriq-1/evidence/t19/fix1/ci"),
                str(evidence) + "/../" + evidence.name,
                str(root),
            ]:
                with self.subTest(path=path), self.assertRaises(ValueError):
                    ci_userns.evidence_path(root, {**environment, "VERIQ_DESKTOP_EVIDENCE": path})
            evidence.rmdir()
            target = root / "outside"
            target.mkdir()
            evidence.symlink_to(target, target_is_directory=True)
            with self.assertRaises(ValueError):
                ci_userns.evidence_path(root, environment)
            evidence.unlink()
            evidence.parent.rmdir()
            evidence.parent.symlink_to(target, target_is_directory=True)
            (target / evidence.name).mkdir()
            with self.assertRaises(ValueError):
                ci_userns.evidence_path(root, environment)

    def test_profile_paths_and_root_owned_file_identity_fail_closed(self):
        """Exact paths must reject AppArmor wildcards, variables, quotes, control characters, or parent jumps.

        Same-named bytes created by the current ordinary user also do not constitute root policy ownership; the
        test reads only real temporary files and does not change local file ownership to manufacture a pass.
        """
        name = "veriq-t19-99999999999999-1-electron"
        text = ci_userns.profile_text(name, "/job/node_modules/.pnpm/electron@45.3.1/dist/electron")
        self.assertIn(
            "profile " + name + ' "/job/node_modules/.pnpm/electron@45.3.1/dist/electron"',
            text,
        )
        self.assertEqual(text.count("userns,"), 1)
        for value in [
            "relative",
            "/job/**/chrome",
            "/job/{one,two}/chrome",
            "/job/@{HOME}/chrome",
            '/job/"chrome',
            "/job/chrome\n",
            "/job/../chrome",
        ]:
            with self.assertRaisesRegex(ValueError, "CI_PROFILE_PATH_INVALID"):
                ci_userns.profile_text(name, value)
        with tempfile.TemporaryDirectory(prefix="veriq-policy-file-") as directory:
            path = Path(directory) / "profile"
            self.assertFalse(ci_userns.owned_file(path, text))
            path.write_text(text)
            with self.assertRaisesRegex(ValueError, "CI_PROFILE_OWNERSHIP_MISMATCH"):
                ci_userns.owned_file(path, text)

    def test_cookie_copy_requires_exact_path_and_independent_bound_bytes(self):
        """The Cookie policy accepts only the evidence-bound independent copy in the fixed build directory.

        It keeps confirming the shared source bytes are unchanged; the test uses its own small files to simulate
        identity without executing Electron, and a tampered copy, hard link, or arbitrary external path must be
        rejected before load.
        """

        with tempfile.TemporaryDirectory(prefix="veriq-cookie-copy-") as directory:
            root = Path(directory).resolve()
            evidence = root / "evidence"
            evidence.mkdir()
            source = root / "desktop/node_modules/electron/dist/electron"
            selected = root / "desktop/build/electron-cookie/electron"
            source.parent.mkdir(parents=True)
            selected.parent.mkdir(parents=True)
            source.write_bytes(b"original")
            selected.write_bytes(b"modified")
            record = {
                "original": str(source),
                "executable": str(selected),
                "originalSha256": hashlib.sha256(b"original").hexdigest(),
                "modifiedSha256": hashlib.sha256(b"modified").hexdigest(),
                "packageVersion": "45.3.1",
                "toolVersion": "1.8.0",
                "before": {"version": "1", "1": 48},
                "after": {"version": "1", "1": 49},
                "independentCopy": True,
                "sourceUnchanged": True,
            }
            (evidence / "cookie-fuses.json").write_text(json.dumps(record))
            self.assertEqual(ci_userns.cookie_electron(root, evidence), selected)
            selected.write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "CI_COOKIE_COPY_INVALID"):
                ci_userns.cookie_electron(root, evidence)
            selected.unlink()
            selected.hardlink_to(source)
            with self.assertRaisesRegex(ValueError, "CI_COOKIE_COPY_INVALID"):
                ci_userns.cookie_electron(root, evidence)
            record["executable"] = str(root / "other/electron")
            (evidence / "cookie-fuses.json").write_text(json.dumps(record))
            with self.assertRaisesRegex(ValueError, "CI_COOKIE_COPY_INVALID"):
                ci_userns.cookie_electron(root, evidence)

    def test_policy_bytes_reject_crlf_and_cr_even_with_trusted_metadata(self):
        """Policy byte verification must not accept different content through newline normalization.

        This case only replaces root metadata observation while reading a temporary file; LF bytes pass, CRLF and
        CR rewrites must fail, and no local chown or real policy file is touched.
        """
        text = ci_userns.profile_text("veriq-t20-server-12345-2-shell", "/job/shell", "server")
        with tempfile.TemporaryDirectory(prefix="veriq-policy-bytes-") as directory:
            path = Path(directory) / "profile"
            path.write_bytes(text.encode())
            path.chmod(0o644)
            values = list(path.stat())
            values[4] = values[5] = 0
            with patch.object(Path, "lstat", return_value=os.stat_result(values)):
                self.assertTrue(ci_userns.owned_file(path, text))
                for newline in (b"\r\n", b"\r"):
                    with self.subTest(newline=newline):
                        path.write_bytes(text.encode().replace(b"\n", newline))
                        with self.assertRaisesRegex(ValueError, "CI_PROFILE_OWNERSHIP_MISMATCH"):
                            ci_userns.owned_file(path, text)

    def test_partial_install_drains_only_owned_entries_and_keeps_failure_visible(self):
        """The controlled state has the first policy loaded, the second file-only, and the third not installed.

        Cleanup must send unload commands only for actually loaded ones and reclaim two owned files; on unload
        failure it continues other entries but finally fails, never force-deleting a still-loaded policy and
        claiming completion.
        """
        for fail in (False, True):
            with self.subTest(fail=fail):
                self._check_partial_cleanup(fail)

    def test_server_context_rejects_mixed_jobs_root_and_self_hosted(self):
        """Server authorization may come only from the complete known workflow-and-job combination.

        A desktop-name mix, self-hosting, or admin identity must be rejected before host commands; this case
        verifies only pure context and dispatch boundaries and never runs privileged policy operations locally.
        """
        environment = {
            "GITHUB_ACTIONS": "true",
            "VERIQ_CI_RUNNER_ENVIRONMENT": "github-hosted",
            "RUNNER_OS": "Linux",
            "GITHUB_JOB": "ubuntu-release",
            "GITHUB_WORKFLOW": "Server release verification",
            "GITHUB_RUN_ID": "12345",
            "GITHUB_RUN_ATTEMPT": "2",
        }
        release = {"ID": "ubuntu", "VERSION_ID": "24.04"}
        self.assertEqual(
            ci_userns.job_identity(environment, release, "server"),
            "veriq-t20-server-12345-2",
        )
        for changes in [
            {"GITHUB_JOB": "ubuntu-desktop"},
            {"GITHUB_WORKFLOW": "Desktop focused verification"},
            {"VERIQ_CI_RUNNER_ENVIRONMENT": "self-hosted"},
            {"RUNNER_OS": "Windows"},
            {"GITHUB_RUN_ID": "../other"},
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                ci_userns.job_identity({**environment, **changes}, release, "server")
        with self.assertRaises(ValueError):
            ci_userns.job_identity(environment, release)
        with self.assertRaises(ValueError):
            ci_userns.job_identity(environment, {"ID": "ubuntu", "VERSION_ID": "22.04"}, "server")
        with (
            patch.dict(os.environ, environment, clear=True),
            patch.object(ci_userns.platform, "freedesktop_os_release", return_value=release),
            patch.object(ci_userns.os, "geteuid", return_value=0),
            patch.object(
                ci_userns.sys,
                "argv",
                ["ci_userns.py", "prepare", "--purpose", "server"],
            ),
            patch.object(ci_userns, "invoke") as invoke,
        ):
            with self.assertRaisesRegex(ValueError, "CI_UNPRIVILEGED_RUNNER_REQUIRED"):
                ci_userns.main()
            invoke.assert_not_called()

    def test_server_evidence_and_profile_names_cannot_cross_purpose(self):
        """The server accepts only an independent evidence directory under the source identity and two browser roles.

        A desktop directory, Electron name, or purpose switch must not widen policy; path checks read a real
        temporary directory, and symlinks and wrong source still fail before host commands.
        """
        with tempfile.TemporaryDirectory(prefix="veriq-server-evidence-") as directory:
            root = Path(directory).resolve()
            source = "b" * 40
            evidence = root / f".superpowers/sdd/veriq-1/evidence/t20/server-{source}"
            evidence.mkdir(parents=True)
            environment = {"GITHUB_SHA": source, "VERIQ_SERVER_EVIDENCE": str(evidence)}
            self.assertEqual(ci_userns.evidence_path(root, environment, "server"), evidence)
            for changes in [
                {"GITHUB_SHA": "B" * 40},
                {"GITHUB_SHA": "b" * 39},
                {"VERIQ_SERVER_EVIDENCE": str(evidence).replace("server-", "desktop-")},
                {"VERIQ_SERVER_EVIDENCE": str(evidence) + "/../" + evidence.name},
            ]:
                with self.subTest(changes=changes), self.assertRaises(ValueError):
                    ci_userns.evidence_path(root, {**environment, **changes}, "server")
            with self.assertRaises(ValueError):
                ci_userns.evidence_path(root, environment)
            for kind in ("shell", "chrome"):
                name = f"veriq-t20-server-12345-2-{kind}"
                text = ci_userns.profile_text(name, f"/job/{kind}", "server")
                self.assertIn(f'profile {name} "/job/{kind}"', text)
            with self.assertRaises(ValueError):
                ci_userns.profile_text(
                    "veriq-t20-server-12345-2-electron", "/job/electron", "server"
                )
            with self.assertRaises(ValueError):
                ci_userns.profile_text("veriq-t19-12345-2-shell", "/job/shell", "server")
            evidence.rmdir()
            target = root / "target"
            target.mkdir()
            evidence.symlink_to(target, target_is_directory=True)
            with self.assertRaises(ValueError):
                ci_userns.evidence_path(root, environment, "server")

    def test_server_binaries_need_exact_locked_browser_roles_without_electron(self):
        """The server keeps verifying locked-browser file identity, version, and ownership rejection paths.

        This prevents the added Web purpose from changing the original two-role authorization boundary.
        """
        self._check_locked_browser_roles_without_electron("server")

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

    def test_server_browser_redirects_never_authorize_another_checkout_binary(self):
        """The server keeps rejecting symlinks on the cache directory, distribution parent, and leaf file.

        The real path must exactly match the locked browser distribution location.
        """
        self._check_browser_redirects("server")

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
                        patch.object(
                            ci_userns,
                            "invoke",
                            return_value=ci_userns.subprocess.CompletedProcess(
                                [], 0, "Chromium 158.0.8127.18", ""
                            ),
                        ),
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

    def test_desktop_keeps_fuse_copy_and_rejects_browser_cache_or_shell_redirects(self):
        """Normal desktop's three roles still accept the independent fuse copy.

        They do not accept the original-package Electron; browser-cache or shell redirects must not widen exact-path
        authorization. Temporary files and digests use official validation, only the browser version command uses
        a double, and nothing starts or loads policy locally.
        """
        for redirect in ("none", "cache", "shell"):
            with self.subTest(redirect=redirect):
                with tempfile.TemporaryDirectory(prefix="veriq-desktop-redirect-") as directory:
                    root = Path(directory).resolve()
                    evidence = root / "evidence"
                    evidence.mkdir()
                    source = root / "desktop/node_modules/electron/dist/electron"
                    electron = root / "desktop/build/electron-cookie/electron"
                    browsers = root / ".superpowers/cache/playwright"
                    chrome = browsers / "chromium-1254/chrome-linux64/chrome"
                    shell = (
                        browsers
                        / "chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell"
                    )
                    for path in (source, electron, chrome, shell):
                        path.parent.mkdir(parents=True)
                        path.write_bytes(path.name.encode())
                        path.chmod(0o755)
                    source.write_bytes(b"original")
                    electron.write_bytes(b"modified")
                    (source.parent.parent / "package.json").write_text('{"version":"45.3.1"}')
                    (evidence / "cookie-fuses.json").write_text(
                        json.dumps(
                            {
                                "original": str(source),
                                "executable": str(electron),
                                "originalSha256": hashlib.sha256(b"original").hexdigest(),
                                "modifiedSha256": hashlib.sha256(b"modified").hexdigest(),
                                "packageVersion": "45.3.1",
                                "toolVersion": "1.8.0",
                                "after": {"version": "1", "1": 49},
                                "independentCopy": True,
                                "sourceUnchanged": True,
                            }
                        )
                    )
                    if redirect != "none":
                        selected = browsers if redirect == "cache" else shell
                        target = root / "redirected-browser"
                        selected.rename(target)
                        selected.symlink_to(target, target_is_directory=redirect == "cache")
                    with (
                        patch.dict(
                            os.environ,
                            {
                                "PLAYWRIGHT_BROWSERS_PATH": str(browsers),
                                "VERIQ_TEST_HEADED_BROWSER": str(chrome.resolve()),
                                "VERIQ_TEST_ELECTRON": str(electron),
                            },
                            clear=True,
                        ),
                        patch.object(
                            ci_userns,
                            "invoke",
                            return_value=ci_userns.subprocess.CompletedProcess(
                                [], 0, "Chromium 158.0.8127.18", ""
                            ),
                        ),
                    ):
                        if redirect == "none":
                            result = ci_userns.binaries(root, evidence)
                            self.assertEqual(set(result), {"electron", "shell", "chrome"})
                            self.assertEqual(result["electron"]["realpath"], str(electron))
                            self.assertNotEqual(result["electron"]["realpath"], str(source))
                        else:
                            with self.assertRaisesRegex(
                                ValueError, "CI_(BINARY_PATH|BROWSER_ROOT)_MISMATCH"
                            ):
                                ci_userns.binaries(root, evidence)

    def test_missing_state_cleanup_only_accepts_proven_absence_of_owned_residue(self):
        """With server state missing, real observation must still show all owned policies and files absent.

        A missing record alone must not imply completed cleanup or delete unknown members.
        """
        self._check_missing_state_cleanup("server")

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

    def test_prepare_rejects_dangling_state_and_owned_policy_links_before_install(self):
        """Preparation must treat dangling state links and owned policy links as existing placeholders and reject them.

        It must not overwrite or install because exists follows the link; all host commands stay in local doubles at the
        controlled boundary, and the test creates only its own dangling state paths.
        """
        stem = "veriq-t20-server-12345-2"
        baseline = {
            "limits": {
                "apparmor_restrict_unprivileged_userns": "1",
                "unprivileged_userns_clone": "1",
                "max_user_namespaces": "1000",
            },
            "apparmorEnabled": "Y",
            "label": "unconfined",
            "profiles": [],
        }
        selected = {
            "shell": {"realpath": "/job/shell"},
            "chrome": {"realpath": "/job/chrome"},
        }
        for location in ("state", "policy"):
            with self.subTest(location=location):
                with tempfile.TemporaryDirectory(prefix="veriq-prepare-links-") as directory:
                    evidence = Path(directory)
                    state = evidence / "userns-state.json"
                    if location == "state":
                        state.symlink_to(evidence / "missing-target")
                    target = Path("/etc/apparmor.d") / f"{stem}-shell"
                    original = os.path.lexists

                    def exists(
                        path,
                        bound_target=target,
                        bound_location=location,
                        bound_exists=original,
                    ):
                        """Simulate only this purpose's target as a dangling link.

                        Other paths keep real observation, preventing the double from excluding other policies
                        from the rejection scope.
                        """
                        return (
                            True
                            if Path(path) == bound_target and bound_location == "policy"
                            else bound_exists(path)
                        )

                    with (
                        patch.object(ci_userns, "snapshot", return_value=baseline),
                        patch.object(ci_userns, "binaries", return_value=selected),
                        patch.object(ci_userns, "owned_file", return_value=True),
                        patch.object(ci_userns.os.path, "lexists", exists),
                        patch.object(
                            ci_userns,
                            "invoke",
                            return_value=ci_userns.subprocess.CompletedProcess(
                                [], 0, "--skip-cache", ""
                            ),
                        ),
                    ):
                        category = (
                            "CI_PROFILE_STATE_ALREADY_EXISTS"
                            if location == "state"
                            else "CI_PROFILE_ALREADY_EXISTS"
                        )
                        with self.assertRaisesRegex(ValueError, category):
                            ci_userns.prepare(evidence, evidence, stem, "server")

    def test_server_prepare_partial_failure_leaves_exact_intent_for_cleanup(self):
        """After the server's second install fails, cleanup reclaims the first policy from the saved intent.

        The added purpose must not change the original partial-failure compensation semantics.
        """
        self._check_prepare_partial_failure("server")

    def _check_prepare_partial_failure(self, purpose, kinds=("shell", "chrome")):
        """The server's second install and Web's single-role load-receipt failures both keep real intent.

        Cleanup can therefore reclaim actually loaded members; controlled commands affect only the test set and
        touch no real system policy or other acceptance purpose.
        """
        stem = f"{ci_userns.purpose_spec(purpose)['stem']}-12345-2"
        baseline = {
            "limits": {
                "apparmor_restrict_unprivileged_userns": "1",
                "unprivileged_userns_clone": "1",
                "max_user_namespaces": "1000",
            },
            "apparmorEnabled": "Y",
            "label": "unconfined",
            "profiles": ["unrelated (enforce)"],
        }
        files, loaded = set(), set()
        selected = {kind: {"realpath": f"/job/{kind}"} for kind in kinds}
        first = f"{stem}-{kinds[0]}"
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

    def test_server_cleanup_rejects_mixed_or_incomplete_policy_state(self):
        """Cleanup state must fully bind the current purpose and exact role set.

        A missing browser, extra Electron, or desktop state cannot authorize server unload; the failure occurs
        before any host snapshot or command, preventing tampered intent from shrinking roles or touching other
        purposes' policies.
        """
        stem = "veriq-t20-server-12345-2"
        state = {
            "stem": stem,
            "purpose": "server",
            "kinds": ["shell", "chrome"],
            "parser": "/usr/sbin/apparmor_parser",
            "binaries": {
                "shell": {"realpath": "/job/shell"},
                "chrome": {"realpath": "/job/chrome"},
            },
        }
        faults = [
            {"purpose": "desktop"},
            {"kinds": ["shell"]},
            {"binaries": {"shell": {"realpath": "/job/shell"}}},
            {
                "binaries": {
                    **state["binaries"],
                    "electron": {"realpath": "/job/electron"},
                }
            },
        ]
        with tempfile.TemporaryDirectory(prefix="veriq-server-state-") as directory:
            evidence = Path(directory)
            for fault in faults:
                with self.subTest(fault=fault):
                    (evidence / "userns-state.json").write_text(json.dumps({**state, **fault}))
                    with patch.object(ci_userns, "snapshot") as observe:
                        with self.assertRaisesRegex(ValueError, "CI_PROFILE_STATE_MISMATCH"):
                            ci_userns.cleanup(evidence, stem, "server")
                        observe.assert_not_called()

    def test_server_partial_install_only_cleans_two_owned_roles_and_preserves_failure(
        self,
    ):
        """Server partial install reclaims only this purpose's two policies.

        Same-round desktop policies are always preserved; unload failure must continue with the other one and fail
        explicitly. Sending a command or deleting a file must not be mistaken for a confirmed kernel unload, and
        all commands still update only sets owned by this test.
        """
        for fail in (False, True):
            with self.subTest(fail=fail):
                self._check_partial_cleanup(fail, "server")

    def test_successful_unload_command_cannot_delete_a_still_loaded_server_profile(
        self,
    ):
        """Even when the unload command returns success, the actual policy set must prove the target disappeared.

        Otherwise keep the policy file for later compensation and fail explicitly; the local drill updates only
        owned controlled sets and must not treat a command receipt as real kernel state or expand to other
        purposes' policies.
        """
        self._check_partial_cleanup(False, "server", unconfirmed=True)

    def test_unrelated_profile_mode_change_cannot_be_reported_as_unchanged(self):
        """An unrelated policy whose name is unchanged but mode changed must not be recorded as unaffected.

        Cleanup still removes only this purpose's exact members and fails explicitly; the controlled snapshot
        deliberately keeps the name but changes the mode, using real comparison logic to prove final evidence cannot
        hide external-policy weakening.
        """
        self._check_partial_cleanup(False, "server", external_mode=True)

    def test_web_context_is_fixed_and_cannot_borrow_another_job_or_host(self):
        """The Web exception accepts only the independent full browser job and official hosted Ubuntu context.

        Component and other-purpose mixes must fail before host commands.
        """
        environment = {
            "GITHUB_ACTIONS": "true",
            "VERIQ_CI_RUNNER_ENVIRONMENT": "github-hosted",
            "RUNNER_OS": "Linux",
            "GITHUB_JOB": "web-full",
            "GITHUB_WORKFLOW": "Interface end-to-end verification",
            "GITHUB_RUN_ID": "12345",
            "GITHUB_RUN_ATTEMPT": "2",
        }
        release = {"ID": "ubuntu", "VERSION_ID": "24.04"}
        self.assertEqual(
            ci_userns.job_identity(environment, release, "web"), "veriq-r02-web-12345-2"
        )
        for changes in [
            {"GITHUB_JOB": "web-components"},
            {"GITHUB_JOB": "ubuntu-release"},
            {"GITHUB_WORKFLOW": "Server release verification"},
            {"GITHUB_WORKFLOW": "Desktop focused verification"},
            {"VERIQ_CI_RUNNER_ENVIRONMENT": "self-hosted"},
            {"GITHUB_ACTIONS": "false"},
            {"RUNNER_OS": "Darwin"},
            {"GITHUB_RUN_ID": "../other"},
            {"GITHUB_RUN_ATTEMPT": "0"},
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                ci_userns.job_identity({**environment, **changes}, release, "web")
        for purpose in ("desktop", "server"):
            with self.subTest(purpose=purpose), self.assertRaises(ValueError):
                ci_userns.job_identity(environment, release, purpose)
        with self.assertRaisesRegex(ValueError, "CI_UBUNTU_2404_REQUIRED"):
            ci_userns.job_identity(environment, {"ID": "ubuntu", "VERSION_ID": "22.04"}, "web")
        with (
            patch.dict(os.environ, environment, clear=True),
            patch.object(ci_userns.platform, "freedesktop_os_release", return_value=release),
            patch.object(ci_userns.os, "geteuid", return_value=0),
            patch.object(ci_userns.sys, "argv", ["ci_userns.py", "prepare", "--purpose", "web"]),
            patch.object(ci_userns, "invoke") as invoke,
        ):
            with self.assertRaisesRegex(ValueError, "CI_UNPRIVILEGED_RUNNER_REQUIRED"):
                ci_userns.main()
            invoke.assert_not_called()

    def test_web_source_evidence_and_dispatch_stay_separate_from_other_purposes(self):
        """Web preparation and cleanup bind this source's unique evidence directory and Chrome.

        Wrong source, extra browser roles, and path links cannot gain authorization.
        """
        with tempfile.TemporaryDirectory(prefix="veriq-web-evidence-") as directory:
            root = Path(directory).resolve()
            source = "c" * 40
            evidence = root / f".superpowers/sdd/veriq-1/evidence/t20/web-{source}"
            evidence.mkdir(parents=True)
            environment = {
                "GITHUB_SHA": source,
                "VERIQ_WEB_USERNS_EVIDENCE": str(evidence),
            }
            self.assertEqual(ci_userns.evidence_path(root, environment, "web"), evidence)
            for changes in [
                {"GITHUB_SHA": "C" * 40},
                {"GITHUB_SHA": "c" * 39},
                {"GITHUB_SHA": "d" * 40},
                {"VERIQ_WEB_USERNS_EVIDENCE": str(evidence).replace("web-", "server-")},
                {"VERIQ_WEB_USERNS_EVIDENCE": str(evidence) + "/../" + evidence.name},
            ]:
                with self.subTest(changes=changes), self.assertRaises(ValueError):
                    ci_userns.evidence_path(root, {**environment, **changes}, "web")
            for purpose in ("desktop", "server"):
                with self.subTest(purpose=purpose), self.assertRaises(ValueError):
                    ci_userns.evidence_path(root, environment, purpose)
            name = "veriq-r02-web-12345-2-chrome"
            text = ci_userns.profile_text(name, "/job/chrome", "web")
            self.assertIn(f'profile {name} "/job/chrome"', text)
            for name in (
                "veriq-r02-web-12345-2-shell",
                "veriq-r02-web-12345-2-electron",
                "veriq-t20-server-12345-2-shell",
            ):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    ci_userns.profile_text(name, "/job/browser", "web")
            for operation in ("prepare", "cleanup"):
                with (
                    patch.dict(
                        os.environ,
                        {**environment, "GITHUB_WORKSPACE": str(root)},
                        clear=True,
                    ),
                    patch.object(ci_userns, "__file__", str(root / "tests/e2e/support/ci_userns.py")),
                    patch.object(ci_userns, "job_identity", return_value="veriq-r02-web-12345-2"),
                    patch.object(ci_userns.platform, "freedesktop_os_release", return_value={}),
                    patch.object(ci_userns.os, "geteuid", return_value=1000),
                    patch.object(
                        ci_userns.sys,
                        "argv",
                        ["ci_userns.py", operation, "--purpose", "web"],
                    ),
                    patch.object(ci_userns, operation) as dispatch,
                    patch.object(ci_userns, "invoke") as invoke,
                ):
                    ci_userns.main()
                    expected = (root, evidence) if operation == "prepare" else (evidence,)
                    dispatch.assert_called_once_with(*expected, "veriq-r02-web-12345-2", "web")
                    invoke.assert_not_called()
            evidence.rmdir()
            target = root / "redirected"
            target.mkdir()
            evidence.symlink_to(target, target_is_directory=True)
            with self.assertRaises(ValueError):
                ci_userns.evidence_path(root, environment, "web")

    def test_web_exact_browser_roles_reject_electron_metadata_version_and_redirects(
        self,
    ):
        """Web uses the same locked-browser validation as the server and never reads Electron.

        File identity, version, permissions, and every redirect rejection still apply item by item.
        """
        self._check_locked_browser_roles_without_electron("web", ("chrome",))
        self._check_browser_redirects("web")

    def test_web_prepare_failure_retains_exact_chrome_cleanup_intent(self):
        """Web keeps cleanup intent when a command fails after loading Chrome.

        Unload reclaims this member based on actual policy state and verifies kernel limits are unchanged.
        """
        self._check_prepare_partial_failure("web", ("chrome",))

    def test_web_cleanup_keeps_partial_failure_and_unrelated_profiles_visible(self):
        """Web partial cleanup must not swallow unload failure or delete a still-loaded policy.

        Command receipts alone are insufficient; external-policy mode changes must also keep the failure audit result.
        """
        for fail in (False, True):
            with self.subTest(fail=fail):
                self._check_partial_cleanup(fail, "web")
        self._check_partial_cleanup(False, "web", unconfirmed=True)
        self._check_partial_cleanup(False, "web", external_mode=True)

    def test_web_missing_state_requires_proven_absence_and_never_deletes_residue(self):
        """With Web intent state missing, cleanup accepts only complete absence of owned members.

        Loaded policies, files, and dangling links must all be rejected with no compensating deletion.
        """
        self._check_missing_state_cleanup("web", "chrome")

    def test_web_cleanup_rejects_cross_purpose_extra_or_missing_roles(self):
        """Web cleanup accepts only this purpose's single Chrome.

        Desktop or server state, extra roles, and a missing Chrome are rejected before reading the host.
        """
        stem = "veriq-r02-web-12345-2"
        state = {
            "stem": stem,
            "purpose": "web",
            "kinds": ["chrome"],
            "parser": "/usr/sbin/apparmor_parser",
            "binaries": {
                "chrome": {"realpath": "/job/chrome"},
            },
        }
        with tempfile.TemporaryDirectory(prefix="veriq-web-state-") as directory:
            evidence = Path(directory)
            for fault in [
                {"purpose": "desktop"},
                {"purpose": "server"},
                {"kinds": ["shell", "chrome"]},
                {"kinds": []},
                {"binaries": {}},
                {
                    "binaries": {
                        **state["binaries"],
                        "shell": {"realpath": "/job/shell"},
                    }
                },
                {
                    "binaries": {
                        **state["binaries"],
                        "electron": {"realpath": "/job/electron"},
                    }
                },
            ]:
                with self.subTest(fault=fault):
                    (evidence / "userns-state.json").write_text(json.dumps({**state, **fault}))
                    with patch.object(ci_userns, "snapshot") as observe:
                        with self.assertRaisesRegex(ValueError, "CI_PROFILE_STATE_MISMATCH"):
                            ci_userns.cleanup(evidence, stem, "web")
                        observe.assert_not_called()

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
        first = f"{stem}-{kinds[0]}"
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
            loaded = {first}
            files = {f"{stem}-{kind}" for kind in kinds[:2]}
            commands = []
            state = {
                "stem": stem,
                "purpose": purpose,
                "kinds": list(kinds),
                "before": baseline,
                "parser": "/usr/sbin/apparmor_parser",
                "binaries": {kind: {"realpath": f"/job/{kind}"} for kind in kinds},
            }
            (evidence / "userns-state.json").write_text(json.dumps(state))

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

            def command(_evidence, arguments):
                """The command boundary records the exact targets production logic selected.

                It updates only test-owned sets to represent success or controlled unload failure. It never runs
                sudo and never installs, unloads, or deletes any AppArmor policy on the real system.
                """
                commands.append(arguments)
                name = Path(arguments[-1]).name
                self.assertIn(name, {f"{stem}-{kind}" for kind in kinds})
                self.assertEqual(Path(arguments[-1]).parent, Path("/etc/apparmor.d"))
                if arguments[2] == "/usr/sbin/apparmor_parser":
                    self.assertEqual(arguments[3:5], ["--skip-cache", "-R"])
                    if fail:
                        raise RuntimeError("CONTROLLED_UNLOAD_FAILURE")
                    if not unconfirmed:
                        loaded.remove(name)
                else:
                    self.assertEqual(arguments[2:4], ["rm", "--"])
                    files.remove(name)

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
            result = json.loads((evidence / "userns-cleanup.json").read_bytes())
            self.assertEqual(result["globalRestrictionsUnchanged"], True)
            self.assertEqual(
                result["status"],
                "FAILED" if fail or unconfirmed or external_mode else "REMOVED",
            )
            self.assertEqual(
                result["otherProfilesUnchanged"],
                not (external_mode or fail or unconfirmed),
            )
            self.assertEqual(loaded, {first} if fail or unconfirmed else set())
            self.assertEqual(files, loaded)
            self.assertEqual(len(commands), len(kinds[1:2]) + (1 if fail or unconfirmed else 2))


if __name__ == "__main__":
    unittest.main()
