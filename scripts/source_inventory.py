"""Select source boundaries from Git's zero-byte list and record tracked, non-ignored new files and adapter status.

The shared source inventory preserves tracked files and non-ignored new files and records trusted comment-adapter
status. Generated contracts remain source and are excluded by the ratio consumer through the existing three paths only;
the column-width consumer cannot inherit that exemption. This module does not guess unknown suffixes or embedded
languages in configuration; related mixed boundaries require separate research.
"""

from pathlib import Path
import subprocess
from typing import TypedDict

SOURCE_EXTENSIONS = {
    ".py",
    ".pyi",
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".c",
    ".h",
    ".cc",
    ".hh",
    ".cxx",
    ".hxx",
    ".cpp",
    ".hpp",
    ".m",
    ".mm",
    ".java",
    ".sh",
    ".bash",
    ".zsh",
    ".ps1",
    ".sql",
    ".css",
    ".scss",
    ".less",
    ".html",
    ".swift",
    ".go",
    ".rs",
    ".nsh",
    ".nsi",
    ".tpl",
    ".cmake",
}
SOURCE_NAMES = {"Makefile", "CMakeLists.txt", "Dockerfile"}
SOURCE_PATHS = {"deploy/recovery/veriq-recovery", "deploy/linux/veriq-agent-delegated", "deploy/linux/isolation/build-image"}

GENERATED = {
    "apps/desktop/src/shared/operations.generated.ts",
    "packages/contracts/src/api.generated.ts",
    "packages/contracts/src/types.generated.ts",
}
PYTHON_EXTENSIONS = {".py", ".pyi"}
TYPESCRIPT_EXTENSIONS = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
TREE_SITTER_FILE_EXTENSIONS = {".css", ".java", ".html"}
RANGED_FILE_LANGUAGES = {
    **{suffix: suffix[1:] for suffix in TREE_SITTER_FILE_EXTENSIONS},
    ".ps1": "powershell",
    ".sql": "sql",
}


class SourceFile(TypedDict):
    """Keep each selected file's original path and parsing support reason for ratio and width consumers.

    The generated identity expresses only the ratio exclusion policy; it must not cause width checks to discard real
    source.
    """

    path: Path
    language: str
    generated: bool
    unsupportedReason: str | None


def inventory(root: Path) -> list[SourceFile]:
    """Enumerate source from the real index and non-ignored files, marking trusted language adapters.

    Inputs whose comment boundaries cannot be verified retain their path and reason so the ratio consumer fails closed.
    """
    output = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=root,
    )
    paths = {Path(name) for name in output.decode("utf-8").split("\0") if name}
    entries: list[SourceFile] = []
    for path in sorted(paths):
        if (
            not (
                path.suffix in SOURCE_EXTENSIONS
                or path.name in SOURCE_NAMES
                or path.name.startswith("Dockerfile.")
                or path.as_posix() in SOURCE_PATHS
            )
            or not (root / path).is_file()
        ):
            continue
        language = path.suffix.removeprefix(".") or path.name
        reason: str | None = "No trusted syntax/comment adapter for this source language"
        if path.suffix in PYTHON_EXTENSIONS:
            language, reason = "python", None
        elif path.suffix in TYPESCRIPT_EXTENSIONS:
            language, reason = "typescript", None
        elif path.suffix in RANGED_FILE_LANGUAGES:
            language, reason = RANGED_FILE_LANGUAGES[path.suffix], None
        elif path.suffix == ".sh" or path.as_posix() in SOURCE_PATHS:
            language = "shell"
            with (root / path).open("rb") as source:
                first = source.readline().removesuffix(b"\n").removesuffix(b"\r")
            reason = (
                None
                if first in {b"#!/usr/bin/env bash", b"#!/bin/sh"}
                else "Unsupported shell shebang: expected #!/usr/bin/env bash or #!/bin/sh"
            )
        entries.append(
            {
                "path": path,
                "language": language,
                "generated": path.as_posix() in GENERATED,
                "unsupportedReason": reason,
            }
        )
    return entries
