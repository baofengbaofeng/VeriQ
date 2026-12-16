"""Shared acceptance fixtures build a temporary Git repository with controlled inputs and raw bytes.

They reuse the frozen parser and the real audit entry point.
"""

import importlib.util
import json
import pathlib
import shutil
import subprocess
import sys
from typing import Any, cast

import pytest

_ROOT = pathlib.Path(__file__).resolve().parents[2]


@pytest.fixture(name="repository")
def repository_fixture(tmp_path: pathlib.Path) -> pathlib.Path:
    """Creates a tiny repository enumerating only expected inputs, keeps scripts read-only, and links the locked parser.

    The CLI needs the script copy at its original relative path to verify that the script location, not the caller,
    determines the repository root.

    """
    root = tmp_path / "checkout"
    root.mkdir()
    subprocess.run(["git", "init", "-q", "--template=", str(root)], check=True)
    (root / ".gitignore").write_text("scripts/\npackages/\n", encoding="utf-8")
    scripts = root / "scripts"
    scripts.mkdir()
    for name in (
        "comment_ranges.mjs",
        "comment_audit.py",
        "source_inventory.py",
        "comment_syntax.py",
        "comment_mysql.py",
        "comment_powershell.py",
        "comment_powershell_process.py",
    ):
        target = scripts / name
        shutil.copyfile(_ROOT / "scripts" / name, target)
        target.chmod(0o444)
    dependencies = root / "packages/compiler/node_modules"
    dependencies.mkdir(parents=True)
    (dependencies / "typescript").symlink_to(
        (_ROOT / "packages/compiler/node_modules/typescript").resolve(),
        target_is_directory=True,
    )
    return root


def write_source(root: pathlib.Path, name: str, text: str) -> None:
    """Writes the selected source as explicit UTF8 bytes so the temporary repository keeps real newlines and boundaries.

    Short comments and non-English text in the input are audit rule counterexamples, not source comments in this test.

    """
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(text.encode("utf-8"))


def audit(root: pathlib.Path) -> dict[str, Any]:
    """Hands the temporary repository to the release audit function so parse errors and range offsets propagate.

    CLI tests separately run the read-only script copy to verify the public report file and process exit code.

    """
    spec = importlib.util.spec_from_file_location(
        "veriq_comment_audit", _ROOT / "scripts/comment_audit.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return cast(dict[str, Any], module.audit(root))


def run_typescript_bridge(root: pathlib.Path, paths: list[str]) -> subprocess.CompletedProcess[str]:
    """Feeds file names to the real compiler process over the release bridge JSON text protocol.

    The captured output and diagnostics let the range acceptance check each field.

    """
    return subprocess.run(
        ["node", "scripts/comment_ranges.mjs"],
        cwd=root,
        input=json.dumps(paths),
        capture_output=True,
        text=True,
        check=True,
    )


def run_audit_cli(
    root: pathlib.Path, output: pathlib.Path, cwd: pathlib.Path
) -> subprocess.CompletedProcess[str]:
    """Calls the release audit script in the temporary repository and keeps the real exit code and text output.

    Each test picks its own working directory and report file path independently.

    """
    return subprocess.run(
        [
            sys.executable,
            "-B",
            str(root / "scripts/comment_audit.py"),
            "--output",
            str(output),
        ],
        cwd=cwd,
        capture_output=True,
        check=False,
        text=True,
    )


LONG_BODY = (
    "Comment audit keeps real syntax ranges and checks each first line length "
    "without polluting code counts"
)


def failed_ratio_report(root: pathlib.Path, output: pathlib.Path, cwd: pathlib.Path) -> dict:
    """Read the complete public report produced by a source that falls below the comment ratio."""
    result = run_audit_cli(root, output, cwd)
    assert result.returncode == 1
    assert result.stderr == ""
    report = json.loads(output.read_text(encoding="utf-8"))
    assert set(report) == {
        "method",
        "generatedExclusions",
        "requiresHumanQualityReview",
        "ratio",
        "observedRatio",
        "coverageComplete",
        "unsupportedPaths",
        "passed",
        "files",
        "violations",
    }
    return report
