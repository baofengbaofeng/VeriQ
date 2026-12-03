"""Display-width acceptance uses an independent temporary Git repository to check source selection.

It also checks command exit status, CJK boundaries, and the diagnostic constraint of not echoing source bodies.

Tests create only controlled text and indexes, install no dependencies, make no network connections, and do not treat
file extensions or import statements as an exemption from width limits.
"""

import importlib.util
from pathlib import Path
import subprocess
import sys
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/line_width.py"


def _checker() -> Any:
    """Import the actually published line-width tool directly to check observable counting results.

    This avoids duplicating the character-classification algorithm in acceptance and masking the same
    implementation error.
    """
    spec = importlib.util.spec_from_file_location("veriq_line_width", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("text", "columns"),
    [
        ("中" * 60, 120),
        ("中" * 61, 122),
        ("Ａ" * 60, 120),
        ("e\u0301" * 60, 60),
        ("a\u200db", 2),
        ("中文ascii", 9),
        ("    # " + "中" * 57, 120),
        ("\t中", 6),
        ("a\t中", 6),
        ("abcd\t中", 10),
    ],
)
def test_display_width_uses_editor_columns(text: str, columns: int) -> None:
    """Independently list expected columns for CJK, full-width, combining characters, and different tab starts.

    This verifies that indentation and comment prefixes both consume the same display-width budget.
    """
    assert _checker().display_width(text) == columns


@pytest.fixture(name="repository")
def repository_fixture(tmp_path: Path) -> Path:
    """Each acceptance creates an independent temporary repository and enumerates files through real Git commands.

    This ensures ignore rules and tracked files are not filtered early by simulated calls.
    """
    subprocess.run(["git", "init", "-q", "--template=", str(tmp_path)], check=True)
    return tmp_path


def _write(root: Path, name: str, text: str) -> None:
    """Source fixtures are written only to the specified relative paths of the temporary repository.

    Encoding is explicit, and parent-directory creation does not change the enumeration method actually used
    by the checker.
    """
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def _run(root: Path) -> subprocess.CompletedProcess[str]:
    """Run the real command in an independent process and collect output and exit code.

    This ensures source violations cannot be misjudged as command success merely through direct function calls.
    """
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(root)],
        capture_output=True,
        text=True,
        check=False,
    )


def test_scope_includes_generated_and_native_sources(repository: Path) -> None:
    """Multilingual and generated sources must all enter the real file enumeration scope.

    Documentation, lock files, and ignored dependencies must not pollute source-check results merely through
    long bodies.
    """
    sources = [
        "apps/source.py",
        "app.tsx",
        "generated/api.generated.ts",
        "native/source.cc",
        "native/source.mm",
        "native/source.hxx",
        "setup.ps1",
        "install.nsi",
        "style.scss",
        "Makefile",
        "CMakeLists.txt",
        "Dockerfile.OE",
        "deploy/desktop/macos/scripts/preinstall",
    ]
    for name in sources:
        _write(repository, name, "中" * 61 + "\n")
    _write(repository, ".gitignore", "node_modules/\nignored.py\n")
    for name in [
        "README.md",
        "schema.json",
        "pnpm-lock.yaml",
        "node_modules/dependency.ts",
        "ignored.py",
    ]:
        _write(repository, name, "中" * 61 + "\n")
    actual = {path.as_posix() for path in _checker().source_paths(repository)}
    assert actual == set(sources)
    assert {path for path, _, _ in _checker().check_sources(repository)} == set(sources)


def test_tracked_source_remains_selected_after_ignore_change(repository: Path) -> None:
    """Tracked project sources must keep being checked even if they later match an ignore rule.

    This prevents a newly added ignore entry from masking existing over-limit code in the repository.
    """
    _write(repository, "source.ts", "中" * 61 + "\n")
    subprocess.run(["git", "add", "source.ts"], cwd=repository, check=True)
    _write(repository, ".gitignore", "source.ts\n")
    assert _checker().check_sources(repository) == [("source.ts", 1, 122)]


def test_cli_reports_columns_without_source_body(repository: Path) -> None:
    """The boundary line must pass while the immediately following over-limit line must produce a non-zero exit code.

    Diagnostics return only position and column count and never echo the controlled sensitive marker from the source.
    """
    secret_marker = "sensitive_fixture_value"
    _write(repository, "source.py", "中" * 60 + "\n" + secret_marker + "中" * 61 + "\n")
    result = _run(repository)
    assert result.returncode == 1
    assert "source.py:2: display width 145 exceeds 120 columns" in result.stdout
    assert secret_marker not in result.stdout + result.stderr
    _write(repository, "source.py", "中" * 60 + "\n")
    assert _run(repository).returncode == 0


def test_imports_receive_no_width_exemption(repository: Path) -> None:
    """An import statement must still fail when its physical display width exceeds the hard limit.

    The checker may not relax the budget because a line looks machine-generated or has a long module path.
    """
    _write(repository, "source.ts", 'import value from "' + "a" * 121 + '";\n')
    assert _run(repository).returncode == 1


@pytest.mark.parametrize("separator", ["\u2028", "\u0085", "\f"])
def test_unicode_separators_do_not_split_physical_lines(repository: Path, separator: str) -> None:
    """Special separator characters inside source literals still consume the same physical-line budget.

    Only an actual file newline may reset the column count, preventing over-limit bodies from escaping
    detection when split incorrectly.
    """
    _write(repository, "source.py", "a" * 60 + separator + "b" * 60 + "\n")
    result = _run(repository)
    assert result.returncode == 1
    assert "source.py:1: display width 121 exceeds 120 columns" in result.stdout


def test_cli_fails_closed_when_repository_is_missing(tmp_path: Path) -> None:
    """When the repository cannot be enumerated, the tool must explicitly report a read failure.

    It must not fake zero violations; the diagnostic records only a fixed status and preserves an exit code
    recognizable by command-line callers.
    """
    result = _run(tmp_path / "missing")
    assert result.returncode == 2
    assert "could not read the repository" in result.stderr
