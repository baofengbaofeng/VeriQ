"""Shared source-inventory acceptance uses real miniature Git indexes to verify path boundaries for two consumers.

It keeps column-width checks for generated sources and confirms unsupported languages block the ratio.

Counterexamples with newlines in filenames are written directly to the filesystem and index, without replacing Git's
NUL-separated contract with a simulated list.
"""

import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]


def _tool(name: str) -> Any:
    """Import inventory consumers from actual production paths to keep the existing release invocation style.

    Tests neither duplicate extension sets nor simulate the path list returned by Git.
    """
    spec = importlib.util.spec_from_file_location(
        "veriq_" + name, ROOT / "scripts" / (name + ".py")
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(name="repository")
def repository_fixture(tmp_path: Path) -> Path:
    """Each case creates an independent index and writes source and ignore rules only in the temporary directory.

    This ensures the selection of tracked and newly added paths comes from real Git enumeration.
    """
    subprocess.run(["git", "init", "-q", "--template=", str(tmp_path)], check=True)
    (tmp_path / "scripts").mkdir()
    shutil.copyfile(ROOT / "scripts/comment_ranges.mjs", tmp_path / "scripts/comment_ranges.mjs")
    (tmp_path / ".gitignore").write_text(
        "/scripts/\n/packages/compiler/node_modules/\n", encoding="utf-8"
    )
    dependencies = tmp_path / "packages/compiler/node_modules"
    dependencies.mkdir(parents=True)
    (dependencies / "typescript").symlink_to(
        (ROOT / "packages/compiler/node_modules/typescript").resolve(),
        target_is_directory=True,
    )
    return tmp_path


def _write(root: Path, name: str, text: str = "int value;\n") -> None:
    """Create controlled files and required parent directories precisely.

    Preserve spaces, newlines, and Unicode in names, so path selection cannot depend on line-by-line splitting.
    """
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_both_consumers_keep_git_nul_paths_and_tracked_ignored_sources(
    repository: Path,
) -> None:
    """Newline and Chinese paths must fully enter both consumers.

    Tracked files that later match an ignore rule keep being checked, while untracked dependencies and ordinary
    docs are excluded.
    """
    names = ["tracked.cc", "空 格/换\n行.cc", "tests/new.cxx"]
    for name in names:
        _write(repository, name)
    subprocess.run(["git", "add", "--", "tracked.cc"], cwd=repository, check=True)
    _write(
        repository,
        ".gitignore",
        "/scripts/\n/packages/compiler/node_modules/\ntracked.cc\nignored.cc\nnode_modules/\n",
    )
    for name in [
        "ignored.cc",
        "node_modules/dependency.cc",
        "README.md",
        "schema.json",
    ]:
        _write(repository, name)
    assert [p.as_posix() for p in _tool("line_width").source_paths(repository)] == sorted(names)
    report = _tool("comment_audit").audit(repository)
    assert [item["path"] for item in report["unsupportedPaths"]] == sorted(names)
    assert report["files"] == []
    assert report["coverageComplete"] is False
    assert report["ratio"] is None


def test_source_boundary_keeps_all_existing_suffixes_names_and_explicit_path(
    repository: Path,
) -> None:
    """Existing language extensions and build filenames must stay in the column-width scope.

    Currently untrusted languages still appear fully in the ratio-blocking list; missing syntax support must not
    hide paths.
    """
    names = [
        "native/a.c",
        "native/a.h",
        "native/a.cc",
        "native/a.hh",
        "native/a.cxx",
        "native/a.hxx",
        "native/a.cpp",
        "native/a.hpp",
        "native/a.m",
        "native/a.mm",
        "app.java",
        "setup.sh",
        "setup.bash",
        "setup.zsh",
        "setup.ps1",
        "query.sql",
        "style.css",
        "style.scss",
        "style.less",
        "index.html",
        "app.swift",
        "app.go",
        "app.rs",
        "install.nsh",
        "install.nsi",
        "profile.tpl",
        "build.cmake",
        "Makefile",
        "CMakeLists.txt",
        "Dockerfile",
        "Dockerfile.dev",
        "deploy/desktop/macos/scripts/preinstall",
    ]
    for name in names:
        _write(
            repository,
            name,
            "/*" + "中" * 59 + "*/\n" if name in {"style.css", "app.java"} else "中" * 61 + "\n",
        )
    for name in [
        "not-preinstall",
        "nested/preinstall",
        "Dockerfilex",
        "config.gyp",
        "workflow.yml",
    ]:
        _write(repository, name)
    width = _tool("line_width")
    assert [p.as_posix() for p in width.source_paths(repository)] == sorted(names)
    assert width.check_sources(repository) == [(name, 1, 122) for name in sorted(names)]
    report = _tool("comment_audit").audit(repository)
    assert [item["path"] for item in report["unsupportedPaths"]] == sorted(
        set(names) - {"style.css", "app.java", "index.html", "setup.ps1", "query.sql"}
    )
    assert all(item["reason"] for item in report["unsupportedPaths"])
    assert report["files"] == [
        {"path": "app.java", "commentLines": 1, "codeLines": 0},
        {"path": "index.html", "commentLines": 0, "codeLines": 1},
        {"path": "query.sql", "commentLines": 0, "codeLines": 1},
        {"path": "setup.ps1", "commentLines": 0, "codeLines": 1},
        {"path": "style.css", "commentLines": 1, "codeLines": 0},
    ]


def test_mysql_real_comments_are_counted_without_hiding_code(repository: Path) -> None:
    """Use the official audit to prove actual line comments and same-line queries are accounted separately.

    Optimizer hints, minus signs, and strings do not increase the explanation count.
    """
    explanation = (
        "This note records the original fields and execution order checked "
        "before and after the frozen migration."
    )
    _write(
        repository,
        "migration.sql",
        f"SELECT /*+ MAX_EXECUTION_TIME(50) */ 9--1;\n-- {explanation}\n"
        f"\nSELECT '/* 业务文字 */'; #{explanation}\n",
    )
    report = _tool("comment_audit").audit(repository)
    assert report["files"] == [{"path": "migration.sql", "commentLines": 2, "codeLines": 2}]
    assert report["unsupportedPaths"] == []
    assert report["violations"] == []
    assert report["ratio"] == 0.5


def test_exact_generated_contracts_remain_width_inputs_but_not_ratio_inputs(
    repository: Path,
) -> None:
    """The three existing generated contracts are excluded only from the ratio and still obey the hard width limit.

    Other generated files with similar names keep participating in the ratio, preventing the shared inventory
    from widening exemptions.
    """
    generated = [
        "apps/desktop/src/shared/operations.generated.ts",
        "packages/contracts/src/api.generated.ts",
        "packages/contracts/src/types.generated.ts",
    ]
    for name in generated:
        _write(repository, name, "中" * 61 + "\n")
    _write(repository, "other.generated.cc", "中" * 61 + "\n")
    width = _tool("line_width")
    assert [p.as_posix() for p in width.source_paths(repository)] == sorted(
        [*generated, "other.generated.cc"]
    )
    assert len(width.check_sources(repository)) == 4
    report = _tool("comment_audit").audit(repository)
    assert report["generatedExclusions"] == sorted(generated)
    assert [item["path"] for item in report["unsupportedPaths"]] == ["other.generated.cc"]
    assert report["ratio"] is None


@pytest.mark.parametrize("shebang", ["#!/bin/sh", "#!/usr/bin/env bash"])
@pytest.mark.parametrize("name", ["setup.sh", "deploy/desktop/macos/scripts/preinstall"])
def test_only_registered_shell_paths_and_exact_shebang_are_supported(
    repository: Path, shebang: str, name: str
) -> None:
    """Precisely registered script paths are included only when the first-line interpreter is in the approved set.

    CRLF does not change recognition, while other suffixes with identical content keep blocking the ratio.
    """
    _write(repository, name, shebang + "\r\necho value\r\n")
    _write(repository, "other.bash", shebang + "\necho value\n")
    report = _tool("comment_audit").audit(repository)
    assert report["files"] == [{"path": name, "commentLines": 0, "codeLines": 2}]
    assert [item["path"] for item in report["unsupportedPaths"]] == ["other.bash"]
    assert report["ratio"] is None
    assert report["passed"] is False


@pytest.mark.parametrize(
    "first",
    [
        "",
        "echo '#!/bin/sh'",
        "#!/bin/zsh",
        "#!/bin/bash",
        "#!/usr/bin/env bash -e",
        "#!/bin/sh ",
    ],
)
def test_missing_and_unknown_interpreters_remain_named_unsupported(
    repository: Path, first: str
) -> None:
    """Missing, unknown, and unapproved-argument interpreters must keep a named blocking path.

    An unknown syntax must not be handed to Bash or removed from the source inventory based on extension alone.
    """
    _write(repository, "unknown.sh", first + "\n")
    report = _tool("comment_audit").audit(repository)
    assert report["files"] == []
    assert report["unsupportedPaths"][0]["path"] == "unknown.sh"
    assert "shebang" in report["unsupportedPaths"][0]["reason"]
    assert report["coverageComplete"] is False


def test_inventory_and_width_work_without_optional_parser_packages(
    repository: Path,
) -> None:
    """An independent interpreter with site packages disabled must still enumerate styles and scripts and check width.

    Path consumers must not import optional mature parsers just to support markers.
    """
    _write(repository, "style.css", "/*" + "中" * 59 + "*/\n")
    _write(repository, "setup.sh", "#!/bin/sh\n")
    _write(repository, "sample.java", "class X {}\n")
    _write(repository, "sample.html", "<p>中文</p>\n")
    result = subprocess.run(
        [
            sys.executable,
            "-S",
            "-c",
            "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
            "import source_inventory, line_width; root=Path(sys.argv[2]); "
            "assert len(source_inventory.inventory(root)) == 4; "
            "assert line_width.check_sources(root) == [('style.css', 1, 122)]; "
            "assert not any(k.startswith('tree_sitter') for k in sys.modules)",
            str(ROOT / "scripts"),
            str(repository),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_java_inventory_routes_without_excluding_guarded_files(
    repository: Path,
) -> None:
    """All Java suffixes stay in the source inventory and route to mature adaptation.

    Raw-escape restrictions are rejected only by the consumer; the path must not be silently removed from the
    denominator.
    """
    _write(repository, "sample.java", "//" + chr(92) + "u000a class X {}")
    (entry,) = _tool("source_inventory").inventory(repository)
    assert entry["language"] == "java"
    assert entry["unsupportedReason"] is None
    assert entry["path"] == Path("sample.java")


def test_html_inventory_routes_even_unqualified_documents(repository: Path) -> None:
    """
    The inventory registers all actual HTML paths.

    Only entry points that consume the mature tree may reject inline scripts; a path must not be silently removed
    from the denominator during inventory.
    """
    _write(repository, "page.html", "<script>hidden_secret</script>")
    (entry,) = _tool("source_inventory").inventory(repository)
    assert entry == {
        "path": Path("page.html"),
        "language": "html",
        "generated": False,
        "unsupportedReason": None,
    }
    assert _tool("line_width").source_paths(repository) == [Path("page.html")]


def test_html_comment_width_keeps_delimiters_and_wide_characters(
    repository: Path,
) -> None:
    """
    Body counting can independently satisfy the Chinese-length rule.

    Column-width scanning must still count all actual delimiters, indentation, and wide characters, ensuring
    both measures are verifiable.
    """
    _write(repository, "width.html", "<!--" + "中" * 57 + "-->")
    assert _tool("line_width").check_sources(repository) == [("width.html", 1, 121)]
