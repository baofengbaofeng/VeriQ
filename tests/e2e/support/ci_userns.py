"""Create exact userns exceptions for job binaries only on known GitHub-hosted Ubuntu24.04 acceptance.

This covers desktop, server, and Web acceptance; the module changes no global sysctl, is not suitable as a user
installation step, and does not run sudo-bearing applications.
"""

import hashlib
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys
from typing import Any, TypedDict

KINDS = ("electron", "shell", "chrome")


class PurposeSpec(TypedDict):
    """Each purpose binds a workflow, job, profile stem, and full role set.

    Callers cannot assemble a new host authorization combination or shrink the cleanup scope via parameters.
    """

    workflow: str
    job: str
    stem: str
    kinds: tuple[str, ...]
    evidence: str


PURPOSES: dict[str, PurposeSpec] = {
    "desktop": {
        "workflow": "Desktop focused verification",
        "job": "ubuntu-desktop",
        "stem": "veriq-t19",
        "kinds": KINDS,
        "evidence": "VERIQ_DESKTOP_EVIDENCE",
    },
    "server": {
        "workflow": "Server release verification",
        "job": "ubuntu-release",
        "stem": "veriq-t20-server",
        "kinds": ("shell", "chrome"),
        "evidence": "VERIQ_SERVER_EVIDENCE",
    },
    "web": {
        "workflow": "Interface end-to-end verification",
        "job": "web-full",
        "stem": "veriq-r02-web",
        "kinds": ("chrome",),
        "evidence": "VERIQ_WEB_USERNS_EVIDENCE",
    },
}
LIMITS = {
    "apparmor_restrict_unprivileged_userns": "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
    "unprivileged_userns_clone": "/proc/sys/kernel/unprivileged_userns_clone",
    "max_user_namespaces": "/proc/sys/user/max_user_namespaces",
}


def purpose_spec(purpose: str) -> PurposeSpec:
    """A purpose may select only one of three pre-audited complete authorization specs.

    Unknown values are rejected before reading host configuration or running commands, and no policy scope is
    derived from arbitrary names.
    """
    if purpose not in PURPOSES:
        raise ValueError("CI_PROFILE_PURPOSE_INVALID")
    return PURPOSES[purpose]


def job_identity(
    environment: dict[str, str], release: dict[str, str], purpose: str = "desktop"
) -> str:
    """The host policy entry must match the official GitHub-hosted context and fixed QA workflow.

    It must also match the actual Ubuntu24.04 release; local calls or self-hosted runners are rejected before
    reading policy files or running any sudo, and the job identity may contain only bounded digits.
    """
    spec = purpose_spec(purpose)
    required = {
        "GITHUB_ACTIONS": "true",
        "VERIQ_CI_RUNNER_ENVIRONMENT": "github-hosted",
        "RUNNER_OS": "Linux",
        "GITHUB_JOB": spec["job"],
        "GITHUB_WORKFLOW": spec["workflow"],
    }
    if any(environment.get(key) != value for key, value in required.items()):
        raise ValueError("CI_HOSTED_CONTEXT_REQUIRED")
    if release.get("ID") != "ubuntu" or release.get("VERSION_ID") != "24.04":
        raise ValueError("CI_UBUNTU_2404_REQUIRED")
    run = environment.get("GITHUB_RUN_ID", "")
    attempt = environment.get("GITHUB_RUN_ATTEMPT", "")
    if not re.fullmatch(r"[1-9][0-9]{0,19}", run) or not re.fullmatch(r"[1-9][0-9]{0,4}", attempt):
        raise ValueError("CI_JOB_ID_INVALID")
    return f"{spec['stem']}-{run}-{attempt}"


def profile_text(name: str, executable: str, purpose: str = "desktop") -> str:
    """The policy uses the official unconfined-plus-userns model.

    Attachment paths must be absolute names without control characters, AppArmor wildcards, or variable
    syntax; each profile has a unique name for this job, so partial loading failures can be unloaded precisely
    one by one without touching others.
    """
    spec = purpose_spec(purpose)
    kinds = "|".join(spec["kinds"])
    pattern = re.escape(spec["stem"]) + r"-[1-9][0-9]{0,19}-[1-9][0-9]{0,4}-(" + kinds + ")"
    if not re.fullmatch(pattern, name):
        raise ValueError("CI_PROFILE_NAME_INVALID")
    if not re.fullmatch(r"/[A-Za-z0-9_./@+-]+", executable):
        raise ValueError("CI_PROFILE_PATH_INVALID")
    if "." in Path(executable).parts or ".." in Path(executable).parts:
        raise ValueError("CI_PROFILE_PATH_INVALID")
    return (
        f'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile {name} "{executable}" flags=(unconfined) '
        f"{{\n    userns,\n}}\n"
    )


def save(path: Path, value: Any) -> None:
    """Audit state is atomically replaced after writing a same-directory temporary file.

    It stores public host configuration and this job's policy identity, without secrets; cleanup uses it to
    confirm original global limits, and a sent unload command is not proof that a policy was actually removed.
    """
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=4) + "\n")
    temporary.replace(path)


def invoke(
    evidence: Path, arguments: list[str], required: bool = True
) -> subprocess.CompletedProcess[str]:
    """External commands receive only explicit argument lists and never a shell.

    Output and diagnostics are kept in the job log; the bounded diagnostic deadline constrains only these
    host-configuration commands, not business execution, browser tests, or stop-receipt time budgets.
    """
    result = subprocess.run(arguments, capture_output=True, text=True, timeout=30, check=False)
    with (evidence / "userns-commands.jsonl").open("a") as stream:
        stream.write(
            json.dumps(
                {
                    "argv": arguments,
                    "code": result.returncode,
                    "stdout": result.stdout,
                    "stderr": result.stderr,
                }
            )
            + "\n"
        )
    if required and result.returncode:
        raise RuntimeError(f"HOST_COMMAND_FAILED {arguments[0]} code={result.returncode}")
    return result


def snapshot(evidence: Path) -> dict[str, Any]:
    """Read real kernel limits, the current AppArmor label, and the loaded profile set.

    The runner's userns probe is recorded; these observations only check eligibility for the official path
    exception, and no step writes sysctl or changes other apps' security settings.
    """
    values = {
        key: Path(path).read_text(encoding="ascii").strip() if Path(path).exists() else None
        for key, path in LIMITS.items()
    }
    profiles = invoke(
        evidence, ["sudo", "-n", "cat", "/sys/kernel/security/apparmor/profiles"]
    ).stdout.splitlines()
    probe = invoke(evidence, ["unshare", "--user", "--map-root-user", "true"], required=False)
    return {
        "limits": values,
        "apparmorEnabled": Path("/sys/module/apparmor/parameters/enabled")
        .read_text(encoding="ascii")
        .strip(),
        "label": os.fsdecode(Path("/proc/self/attr/current").read_bytes()).strip(),
        "profiles": sorted(profiles),
        "usernsProbe": {
            "code": probe.returncode,
            "stdout": probe.stdout,
            "stderr": probe.stderr,
        },
        "uid": os.getuid(),
        "kernel": platform.release(),
    }


def cookie_electron(root: Path, evidence: Path) -> Path:
    """Only the fixed Electron copy created by the fuse producer and byte-verified may enter one of three QA policies.

    The shared package must also remain unchanged; the policy entry rechecks real identity and digest, rejecting
    hard links, symlinks, evidence tampering, and source mismatch, and accepts no arbitrary executable path.
    """
    source = (root / "apps/desktop/node_modules/electron/dist/electron").resolve(strict=True)
    selected = root / "desktop/build/electron-cookie/electron"
    record = json.loads((evidence / "cookie-fuses.json").read_bytes())
    info = selected.lstat()
    original = source.stat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_nlink != 1
        or (info.st_dev, info.st_ino) == (original.st_dev, original.st_ino)
        or selected.resolve(strict=True) != selected
    ):
        raise ValueError("CI_COOKIE_COPY_INVALID")
    expected = {
        "original": str(source),
        "executable": str(selected),
        "packageVersion": "45.3.1",
        "toolVersion": "1.8.0",
    }
    if (
        any(record.get(key) != value for key, value in expected.items())
        or record.get("independentCopy") is not True
        or record.get("sourceUnchanged") is not True
        or record.get("after", {}).get("version") != "1"
        or record.get("after", {}).get("1") != 49
    ):
        raise ValueError("CI_COOKIE_COPY_INVALID")
    for path, key in [(source, "originalSha256"), (selected, "modifiedSha256")]:
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != record.get(key):
                raise ValueError("CI_COOKIE_COPY_INVALID")
    return selected


def _selected_binaries(root: Path, evidence: Path, purpose: str):
    """Resolve only the executable roles and launcher overrides authorized for this workflow."""
    spec = purpose_spec(purpose)
    canonical_root = root / ".superpowers/cache/playwright"
    browser_root = canonical_root.resolve(strict=True)
    if browser_root != canonical_root or os.environ["PLAYWRIGHT_BROWSERS_PATH"] != str(
        canonical_root
    ):
        raise ValueError("CI_BROWSER_ROOT_MISMATCH")
    if Path(os.environ["PLAYWRIGHT_BROWSERS_PATH"]).resolve(strict=True) != browser_root:
        raise ValueError("CI_BROWSER_ROOT_MISMATCH")
    selected = {
        "shell": browser_root
        / "chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell",
        "chrome": browser_root / "chromium-1254/chrome-linux64/chrome",
    }
    selected = {kind: path for kind, path in selected.items() if kind in spec["kinds"]}
    expected = {
        "chrome": os.environ["VERIQ_TEST_HEADED_BROWSER"],
    }
    if purpose == "desktop":
        package = root / "apps/desktop/node_modules/electron"
        if json.loads((package / "package.json").read_bytes())["version"] != "45.3.1":
            raise ValueError("CI_ELECTRON_PACKAGE_MISMATCH")
        selected = {"electron": cookie_electron(root, evidence), **selected}
        expected["electron"] = os.environ["VERIQ_TEST_ELECTRON"]
    if set(selected) != set(spec["kinds"]):
        raise ValueError("CI_PROFILE_ROLE_MISMATCH")
    return selected, expected


def binaries(root: Path, evidence: Path, purpose: str = "desktop") -> dict[str, Any]:
    """The allowlist accepts only this workspace's official Electron package and pinned Playwright1254 paths.

    Each must be a real regular executable with non-SUID permissions and a byte digest; browsers also run a real version
    probe, while Electron's embedded version is recorded separately by a later real window.
    """
    selected, expected = _selected_binaries(root, evidence, purpose)
    spec = purpose_spec(purpose)
    result = {}
    for kind, path in selected.items():
        actual = path.resolve(strict=True)
        if kind != "electron" and actual != path:
            raise ValueError("CI_BINARY_PATH_MISMATCH")
        actual.relative_to(root)
        profile_text(f"{spec['stem']}-1-1-{kind}", str(actual), purpose)
        if kind in expected and Path(expected[kind]).resolve(strict=True) != actual:
            raise ValueError("CI_BINARY_PATH_MISMATCH")
        info = actual.stat()
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & (stat.S_ISUID | stat.S_ISGID)
            or not os.access(actual, os.X_OK)
        ):
            raise ValueError("CI_BINARY_METADATA_INVALID")
        with actual.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        value = {
            "realpath": str(actual),
            "uid": info.st_uid,
            "mode": oct(stat.S_IMODE(info.st_mode)),
            "size": info.st_size,
            "sha256": digest,
        }
        result[kind] = value
        save(evidence / "userns-binaries.json", result)
        if kind != "electron":
            version = invoke(evidence, [str(actual), "--version"]).stdout.strip()
            if not re.search(r"\b158\.0\.8127\.18\b", version):
                raise ValueError("CI_BROWSER_VERSION_MISMATCH")
            value["version"] = version
        else:
            value["packageVersion"] = "45.3.1"
        result[kind] = value
    return result


def owned_file(path: Path, expected: str) -> bool:
    """Confirm the policy file is a root-owned regular 0644 file with this job's exact bytes.

    Do this before loading or deleting. A missing file only means not yet installed; links, replacement, or
    other owners fail closed, and a similarly named external policy is never cleaned.
    """
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != 0
        or info.st_gid != 0
        or stat.S_IMODE(info.st_mode) != 0o644
        or path.read_bytes() != expected.encode("utf-8")
    ):
        raise ValueError("CI_PROFILE_OWNERSHIP_MISMATCH")
    return True


def _install_profile(evidence, state, kind):
    """Record each installed file before loading it so partial installation remains recoverable."""
    name = f"{state['stem']}-{kind}"
    text = profile_text(name, state["binaries"][kind]["realpath"], state["purpose"])
    source = evidence / f"userns-{kind}.profile"
    source.write_text(text)
    target = Path("/etc/apparmor.d") / name
    invoke(
        evidence,
        [
            "sudo",
            "-n",
            "install",
            "-o",
            "root",
            "-g",
            "root",
            "-m",
            "0644",
            str(source),
            str(target),
        ],
    )
    if not owned_file(target, text):
        raise ValueError("CI_PROFILE_INSTALL_MISSING")
    owned = {
        "kind": kind,
        "name": name,
        "path": str(target),
        "sha256": hashlib.sha256(text.encode()).hexdigest(),
        "loaded": False,
    }
    state["owned"].append(owned)
    save(evidence / "userns-state.json", state)
    invoke(evidence, ["sudo", "-n", state["parser"], "--skip-cache", "-a", str(target)])
    owned["loaded"] = True
    save(evidence / "userns-state.json", state)


def _verify_loaded(evidence, before, stem, kinds):
    """Verify only the expected names were added and host restrictions remain unchanged."""
    after = snapshot(evidence)
    save(evidence / "userns-after-load.json", after)
    names = {line.split(" (", 1)[0] for line in after["profiles"]}
    baseline_names = {line.split(" (", 1)[0] for line in before["profiles"]}
    expected_names = {f"{stem}-{kind}" for kind in kinds}
    unrelated = [line for line in after["profiles"] if line.split(" (", 1)[0] not in expected_names]
    if (
        after["limits"] != before["limits"]
        or after["apparmorEnabled"] != before["apparmorEnabled"]
        or after["label"] != before["label"]
        or names != baseline_names | expected_names
        or unrelated != before["profiles"]
    ):
        raise ValueError("CI_PROFILE_LOAD_PROOF_FAILED")


def prepare(root: Path, evidence: Path, stem: str, purpose: str = "desktop") -> None:
    """First persist unmodified host limits and this purpose's exact policy intent.

    Then install root files one by one and load through the mature parser; capability or ownership mismatch
    stops immediately, and always cleanup can reclaim previously loaded parts from saved intent without enabling
    global userns.
    """
    kinds = purpose_spec(purpose)["kinds"]
    state_file = evidence / "userns-state.json"
    if os.path.lexists(state_file):
        raise ValueError("CI_PROFILE_STATE_ALREADY_EXISTS")
    before = snapshot(evidence)
    save(evidence / "userns-before.json", before)
    selected = binaries(root, evidence, purpose)
    if set(selected) != set(kinds):
        raise ValueError("CI_PROFILE_ROLE_MISMATCH")
    save(evidence / "userns-binaries.json", selected)
    if (
        before["apparmorEnabled"] != "Y"
        or before["label"] != "unconfined"
        or before["limits"]["apparmor_restrict_unprivileged_userns"] != "1"
        or before["limits"]["unprivileged_userns_clone"] not in (None, "1")
        or int(before["limits"]["max_user_namespaces"] or "0") <= 0
    ):
        raise ValueError("CI_HOST_RESTRICTIONS_UNSUPPORTED")
    parser = "/usr/sbin/apparmor_parser"
    help_result = invoke(evidence, [parser, "--help"])
    if "--skip-cache" not in help_result.stdout + help_result.stderr:
        raise ValueError("CI_PARSER_SKIP_CACHE_UNAVAILABLE")
    state: dict[str, Any] = {
        "stem": stem,
        "purpose": purpose,
        "kinds": list(kinds),
        "before": before,
        "binaries": selected,
        "parser": parser,
        "owned": [],
    }
    for kind in kinds:
        name = f"{stem}-{kind}"
        if any(line.split(" (", 1)[0] == name for line in before["profiles"]) or os.path.lexists(
            Path("/etc/apparmor.d") / name
        ):
            raise ValueError("CI_PROFILE_ALREADY_EXISTS")
    save(state_file, state)
    for kind in kinds:
        _install_profile(evidence, state, kind)
    _verify_loaded(evidence, before, stem, kinds)
    print("Job-scoped userns profiles loaded; global restrictions unchanged")


def _verify_absence(evidence, stem, purpose, kinds):
    """Require both files and loaded profiles to be absent when no ownership record exists."""
    current = snapshot(evidence)
    owned_names = {f"{stem}-{kind}" for kind in kinds}
    remaining_profiles = [
        line for line in current["profiles"] if line.split(" (", 1)[0] in owned_names
    ]
    files = [
        str(Path("/etc/apparmor.d") / name)
        for name in sorted(owned_names)
        if os.path.lexists(Path("/etc/apparmor.d") / name)
    ]
    residue = bool(remaining_profiles or files)
    save(
        evidence / "userns-cleanup.json",
        {
            "status": "FAILED" if residue else "NOT_INSTALLED",
            "stem": stem,
            "purpose": purpose,
            "after": current,
            "remainingProfiles": remaining_profiles,
            "remainingFiles": files,
            "ownedProfilesAndFilesRemoved": not residue,
        },
    )
    if residue:
        raise ValueError("CI_PROFILE_STATE_MISSING_WITH_RESIDUE")


def _remove_owned_profile(evidence, state, kind):
    """Check file ownership and confirm the unload before removing the matching file."""
    name = f"{state['stem']}-{kind}"
    target = Path("/etc/apparmor.d") / name
    expected = profile_text(name, state["binaries"][kind]["realpath"], state["purpose"])
    current = snapshot(evidence)
    loaded = any(line.split(" (", 1)[0] == name for line in current["profiles"])
    exists = owned_file(target, expected)
    if loaded:
        if not exists:
            raise ValueError("CI_LOADED_PROFILE_FILE_MISSING")
        invoke(
            evidence,
            ["sudo", "-n", state["parser"], "--skip-cache", "-R", str(target)],
        )
        confirmed = snapshot(evidence)
        if any(line.split(" (", 1)[0] == name for line in confirmed["profiles"]):
            raise ValueError("CI_PROFILE_UNLOAD_UNCONFIRMED")
    if exists:
        invoke(evidence, ["sudo", "-n", "rm", "--", str(target)])


def cleanup(evidence: Path, stem: str, purpose: str = "desktop") -> None:
    """Cleanup restores only the fixed names for the current purpose from this intent.

    After confirming loaded identity, unload and delete the same root file one by one; a single failure still
    tries other owned items, and the end verifies all targets gone and global limits unchanged. Cleanup errors
    must not be swallowed as green acceptance.
    """
    kinds = purpose_spec(purpose)["kinds"]
    state_file = evidence / "userns-state.json"
    if not os.path.lexists(state_file):
        _verify_absence(evidence, stem, purpose, kinds)
        return
    if state_file.is_symlink():
        raise ValueError("CI_PROFILE_STATE_MISMATCH")
    state = json.loads(state_file.read_bytes())
    if not isinstance(state, dict) or not isinstance(state.get("binaries"), dict):
        raise ValueError("CI_PROFILE_STATE_MISMATCH")
    expected = {
        "stem": stem,
        "purpose": purpose,
        "kinds": list(kinds),
        "parser": "/usr/sbin/apparmor_parser",
    }
    if any(state.get(key) != value for key, value in expected.items()) or set(
        state["binaries"]
    ) != set(kinds):
        raise ValueError("CI_PROFILE_STATE_MISMATCH")
    errors = []
    for kind in kinds:
        try:
            _remove_owned_profile(evidence, state, kind)
        # Continue reconciling independent profiles after any removal error, then fail the whole run.
        except Exception as error:  # pylint: disable=broad-exception-caught
            errors.append({"kind": kind, "error": str(error)})
    after = snapshot(evidence)
    names = {line.split(" (", 1)[0] for line in after["profiles"]}
    unchanged = (
        after["limits"] == state["before"]["limits"]
        and after["apparmorEnabled"] == state["before"]["apparmorEnabled"]
        and after["label"] == state["before"]["label"]
    )
    other_profiles_unchanged = after["profiles"] == state["before"]["profiles"]
    removed = all(
        f"{stem}-{kind}" not in names
        and not os.path.lexists(Path("/etc/apparmor.d") / f"{stem}-{kind}")
        for kind in kinds
    )
    save(
        evidence / "userns-cleanup.json",
        {
            "status": (
                "REMOVED"
                if removed and unchanged and other_profiles_unchanged and not errors
                else "FAILED"
            ),
            "after": after,
            "globalRestrictionsUnchanged": unchanged,
            "ownedProfilesAndFilesRemoved": removed,
            "otherProfilesUnchanged": other_profiles_unchanged,
            "errors": errors,
        },
    )
    if errors or not unchanged or not other_profiles_unchanged or not removed:
        raise ValueError("CI_PROFILE_CLEANUP_FAILED")
    print("Job-scoped userns profiles removed; global restrictions unchanged")


def evidence_path(root: Path, environment: dict[str, str], purpose: str = "desktop") -> Path:
    """The evidence directory may be derived only from the verified checkout root and full lowercase source SHA.

    The environment variable must exactly match the sole location; symlinks and missing directories are rejected
    per level, so preparation and cleanup cannot widen policy scope via redirects, old candidate paths, or
    user-supplied addresses.
    """
    spec = purpose_spec(purpose)
    source = environment.get("GITHUB_SHA", "")
    if not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("CI_SOURCE_SHA_INVALID")
    relative = Path(f".superpowers/sdd/veriq-1/evidence/t20/{purpose}-{source}")
    expected = root / relative
    if environment.get(spec["evidence"]) != str(expected):
        raise ValueError("CI_EVIDENCE_PATH_MISMATCH")
    current = root
    for part in relative.parts:
        current = current / part
        if current.is_symlink() or not current.is_dir():
            raise ValueError("CI_EVIDENCE_PATH_MISMATCH")
    if expected.resolve(strict=True) != expected:
        raise ValueError("CI_EVIDENCE_PATH_MISMATCH")
    return expected


def main() -> None:
    """The entry verifies the hosted QA context and unprivileged runner identity before any policy read or sudo.

    The evidence directory is also fixed to the current workspace; both prepare and cleanup must pass the same
    boundary, and importing the test module exposes only pure text and context checks without triggering system
    changes.
    """
    arguments = sys.argv[1:]
    purpose = arguments[2] if len(arguments) == 3 and arguments[1] == "--purpose" else "desktop"
    stem = job_identity(dict(os.environ), platform.freedesktop_os_release(), purpose)
    if os.geteuid() == 0:
        raise ValueError("CI_UNPRIVILEGED_RUNNER_REQUIRED")
    root = Path(os.environ["GITHUB_WORKSPACE"]).resolve(strict=True)
    if root != Path(__file__).resolve().parents[3]:
        raise ValueError("CI_CHECKOUT_ROOT_MISMATCH")
    if arguments not in (
        ["prepare"],
        ["cleanup"],
        ["prepare", "--purpose", purpose],
        ["cleanup", "--purpose", purpose],
    ):
        raise ValueError("CI_PROFILE_OPERATION_INVALID")
    operation = arguments[0]
    evidence = evidence_path(root, dict(os.environ), purpose)
    try:
        if operation == "prepare":
            if purpose == "desktop":
                prepare(root, evidence, stem)
            else:
                prepare(root, evidence, stem, purpose)
        else:
            cleanup(evidence, stem, purpose)
    except Exception as error:
        save(
            evidence / f"userns-{operation}-failure.json",
            {"error": str(error), "stem": stem},
        )
        raise


if __name__ == "__main__":
    main()
