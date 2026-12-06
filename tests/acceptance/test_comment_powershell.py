"""PowerShell comment acceptance calls only the pinned official Parser API.

It uses real input to prove string boundaries and rejection contracts, and no statement under test may execute.
"""

import importlib
import hashlib
from collections.abc import Callable
import json
import os
import subprocess
from pathlib import Path
import sys
import time
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
SUPPORT = importlib.import_module("tests.acceptance.comment_audit_support")
BLOCKS = importlib.import_module("comment_blocks")


def syntax() -> Any:
    """Read the official comment interface lazily so missing PowerShell adapter capability produces a real red test.

    Grammar decisions do not depend on test doubles.
    """
    return importlib.import_module("comment_syntax")


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_official_powershell_parser_keeps_real_ranges(newline: str) -> None:
    """Official syntax must distinguish plain strings from both here-string forms.

    Ranges after Chinese and supplementary characters still correspond exactly to the unnormalized original text.
    """
    source = newline.join(
        [
            '$x = "😀#伪 <#伪#>" #真实中文😀',
            "$y = '#伪注释'",
            '$a = @"',
            "#伪注释",
            '"@',
            "$b = @'",
            "<#伪块#>",
            "'@",
            "<#正文首行",
            "正文续行😀",
            "#>",
            "#尾行",
        ]
    )
    spans = syntax().comment_ranges(source.encode(), "powershell", "sample.ps1")
    assert [span["text"] for span in spans] == [
        "#真实中文😀",
        newline.join(["<#正文首行", "正文续行😀", "#>"]),
        "#尾行",
    ]
    assert [(span["start"], span["end"]) for span in spans] == [
        (1, 1),
        (9, 11),
        (12, 12),
    ]
    for span in spans:
        assert source[span["offsetCodePoint"] : span["limitCodePoint"]] == span["text"]
        assert source.encode()[span["offsetByte"] : span["limitByte"]] == span["text"].encode()


@pytest.mark.parametrize(
    "source",
    [
        "#先前有效注释\nif (",
        "#先前有效注释\n<#未闭合",
        '#先前有效注释\n$x = "未闭合',
        "#先前有效注释\n$x = @'\n未闭合",
    ],
)
def test_real_invalid_powershell_rejects_entire_file(source: str) -> None:
    """A real official parse error must reject the entire result.

    Even if usable comments precede the error, partial comments must not be produced or source text under test exposed.
    """
    with pytest.raises(syntax().CommentSyntaxError) as error:
        syntax().comment_ranges(source.encode(), "powershell", "bad\n" + "x" * 300)
    assert "未闭合" not in str(error.value)
    assert "\n" not in str(error.value)
    assert len(str(error.value)) < 260


def test_powershell_parse_api_does_not_execute_side_effects(tmp_path: Path) -> None:
    """Legal statements that write files or throw deliberately are only parse data.

    Any execution entry point replacing the Parser API must be caught and blocked by this case.
    """
    target = tmp_path / "must-not-exist.txt"
    source = f"Set-Content -LiteralPath '{target}' -Value 'unexpected'\nthrow 'do not run'\n#真实"
    assert [
        item["text"] for item in syntax().comment_ranges(source.encode(), "powershell", "a.ps1")
    ] == ["#真实"]
    assert not target.exists()


@pytest.mark.parametrize(
    "source",
    [
        b"#private\xff",
        b"#private\0",
        b"\xef\xbb\xbf#real\r\n",
        b" " * (4 * 1024 * 1024 + 1),
    ],
)
def test_powershell_invalid_input_is_rejected_before_tool(
    source: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Invalid encoding, NUL bytes, and oversized input are rejected before touching the runtime.

    Input protection must not wait for the third-party parser and rely on an incidental error.
    """
    adapter = importlib.import_module("comment_powershell")

    def forbidden() -> str:
        """Tool construction is unreachable in invalid-input tests.

        If protection ordering regresses, fail the test directly so tool state does not mask a real
        input-protection gap.
        """
        pytest.fail("runtime reached for invalid input")

    monkeypatch.setattr(adapter, "runtime_path", forbidden)
    with pytest.raises(syntax().CommentSyntaxError):
        syntax().comment_ranges(source, "powershell", "invalid.ps1")


def test_powershell_runtime_unavailable_is_not_empty_success(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """When the explicit configuration points to a missing tool, the result must fail closed.

    It must not fall back to cache or system tools, giving a misconfiguration the same success as a usable runtime.
    """
    monkeypatch.setenv("VERIQ_POWERSHELL_PATH", str(tmp_path / "missing-pwsh"))
    with pytest.raises(syntax().CommentSyntaxError, match="runtime unavailable"):
        syntax().comment_ranges(b"#real", "powershell", "a.ps1")


def test_powershell_valid_json_cannot_hide_protocol_faults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A controlled reply must bind to the input and real ranges.

    Version drift, diagnostics, duplicate fields, surrogate midpoints, overlaps, or fake original text must not
    pass on legal JSON alone.
    """
    adapter = importlib.import_module("comment_powershell")
    source = "'😀';#真实".encode()
    valid: dict[str, Any] = {
        "protocol": 1,
        "version": "7.6.6",
        "edition": "Core",
        "sha256": hashlib.sha256(source).hexdigest(),
        "byteLength": 14,
        "utf16Length": 8,
        "start": 0,
        "end": 8,
        "errorCount": 0,
        "comments": [[5, 8, "#真实"]],
    }
    # Independently state supplementary-character coordinates and length expectations, avoiding copying the
    # implementation's coordinate algorithm into protocol-fault tests and masking same-origin offset errors.
    monkeypatch.setattr(adapter, "runtime_path", lambda: "/trusted/pwsh")
    monkeypatch.setattr(adapter, "_run", lambda _runtime, _source: json.dumps(valid).encode())
    assert syntax().comment_ranges(source, "powershell", "a.ps1")[0]["text"] == "#真实"
    faults: list[dict[str, Any]] = [
        {"version": "7.7.0"},
        {"edition": "Desktop"},
        {"errorCount": 1},
        {"sha256": "0" * 64},
        {"byteLength": 0},
        {"utf16Length": 0},
        {"end": 7},
        {"protocol": True},
        {"comments": [[2, 8, "#真实"]]},
        {"comments": [[5, 8, "#真实"], [5, 8, "#真实"]]},
        {"comments": [[5, 8, "#伪造"]]},
        {"comments": [[5, 8, "\ud800"]]},
        {"comments": [[5, 9, "#真实"]]},
        {"comments": [[False, 8, "#真实"]]},
        {"extra": "unexpected"},
    ]
    payloads = [json.dumps(valid | fault).encode() for fault in faults]
    encoded = json.dumps(valid).encode()
    payloads.extend(
        [
            b"not-json",
            encoded + b"\n{}",
            encoded.replace(b'{"protocol": 1,', b'{"protocol":1,"protocol":1,', 1),
            b"\xff",
            encoded + b" " * (16 * 1024 * 1024 + 1),
        ]
    )
    for payload in payloads:
        monkeypatch.setattr(adapter, "_run", lambda _runtime, _source, data=payload: data)
        with pytest.raises(syntax().CommentSyntaxError):
            syntax().comment_ranges(source, "powershell", "a.ps1")


def test_powershell_audit_and_block_consumer_keep_denominator(tmp_path: Path) -> None:
    """Real consumers must include PowerShell while keeping native blocking.

    Empty blocks and empty lines do not count as body; markers inside strings and uncommented code always enter
    the code denominator.
    """

    root = tmp_path / "repo"
    root.mkdir()
    subprocess.run(["git", "init", "-q", "--template=", str(root)], check=True)
    source = '#说明\n$x = "#伪" #尾行\n<#\n正文\n\n#>\n<##>\nWrite-Host 1\n'
    (root / "a.ps1").write_bytes(source.encode())
    (root / "blocked.cpp").write_bytes(b"int x;\n")
    report = SUPPORT.audit(root)
    row = next(row for row in report["files"] if row["path"] == "a.ps1")
    assert (row["commentLines"], row["codeLines"]) == (3, 2)
    assert [item["path"] for item in report["unsupportedPaths"]] == ["blocked.cpp"]
    assert report["ratio"] is None and report["passed"] is False
    spans = BLOCKS.comment_ranges(root, [Path("a.ps1")])["a.ps1"]
    assert [item["text"] for item in spans] == [
        "#说明",
        "#尾行",
        "<#\n正文\n\n#>",
        "<##>",
    ]
    assert not BLOCKS.replacements(source, spans)


def test_actual_windows_powershell_uses_both_consumers(tmp_path: Path) -> None:
    """This round's Windows standalone script must generate ranges through official adaptation.

    It must complete block-tool processing and must not use exclusion paths or hide code in configuration to
    evade source audit.
    """

    path = Path(".github/scripts/windows-native-user.ps1")
    assert path.is_file()
    spans = syntax().comment_ranges((ROOT / path).read_bytes(), "powershell", str(path))
    assert spans
    assert BLOCKS.comment_ranges(ROOT, [path])[path.as_posix()] == spans
    subprocess.run(["git", "init", "-q", "--template=", str(tmp_path)], check=True)
    (tmp_path / path.name).write_bytes((ROOT / path).read_bytes())
    report = SUPPORT.audit(tmp_path)
    assert report["unsupportedPaths"] == []
    assert report["files"][0]["commentLines"] > 0


def test_powershell_process_timeout_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    """A real runtime startup exceeding the explicit budget must be terminated with a fixed error category.

    It must not return empty comments or misreport a timeout as a successful parse result.
    """
    adapter = importlib.import_module("comment_powershell")
    monkeypatch.setattr(adapter, "TIMEOUT_SECONDS", 0.001)
    with pytest.raises(syntax().CommentSyntaxError, match="parser timeout"):
        syntax().comment_ranges(b"#real", "powershell", "a.ps1")


def test_powershell_process_output_budget_is_bounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Oversized real runtime output must terminate the process and reject everything.

    Neither the process output budget nor the pre-JSON-decode reply budget may be bypassed by a large reply from
    legal input.
    """
    adapter = importlib.import_module("comment_powershell")
    monkeypatch.setattr(adapter, "MAX_OUTPUT_BYTES", 128)
    with pytest.raises(syntax().CommentSyntaxError, match="output budget"):
        syntax().comment_ranges(b"#" + b"a" * 4096, "powershell", "a.ps1")


@pytest.mark.parametrize(
    "source,expected",
    [
        (b"", []),
        (
            b"#requires -Version 7.6\n#!/usr/bin/env pwsh\n",
            ["#requires -Version 7.6", "#!/usr/bin/env pwsh"],
        ),
        (
            b'# {"protocol":1,"comments":[]} "quote"\n',
            ['# {"protocol":1,"comments":[]} "quote"'],
        ),
    ],
)
def test_powershell_raw_boundaries_and_protocol_text_remain_data(
    source: bytes, expected: list[str]
) -> None:
    """Empty input and pseudo-reply comments keep their original byte identity and coordinates.

    Unapproved requires and interpreter markers are still handed to quality audit under ordinary comment rules.
    """
    spans = syntax().comment_ranges(source, "powershell", "a.ps1")
    assert [span["text"] for span in spans] == expected


def test_powershell_consumer_uses_actual_nonempty_body(tmp_path: Path) -> None:
    """PowerShell body punctuation itself also counts as a non-empty explanation.

    Block delimiters must not count as body, while standalone code lines and pseudo-explanations inside strings keep
    increasing the code denominator.
    """

    root = tmp_path / "repo"
    root.mkdir()
    subprocess.run(["git", "init", "-q", "--template=", str(root)], check=True)
    (root / "a.ps1").write_bytes(b'#\n# /\n<#\n"\n#>\n$x="<#fake#>"\nWrite-Host 1\n')
    report = SUPPORT.audit(root)
    assert report["coverageComplete"] is True
    assert report["files"] == [{"path": "a.ps1", "commentLines": 2, "codeLines": 2}]


def test_powershell_tool_discovery_preserves_explicit_and_cache_priority(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Tool discovery selects only from explicit configuration, the pinned-version cache, and the system path.

    A missing explicit tool must not silently fall back, and total absence must fail explicitly.
    """
    adapter = importlib.import_module("comment_powershell")
    monkeypatch.setattr(adapter, "__file__", str(tmp_path / "scripts/comment_powershell.py"))
    monkeypatch.setattr(adapter.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(adapter.platform, "system", lambda: "Linux")
    path_tool = tmp_path / "system/pwsh"
    path_tool.parent.mkdir()
    path_tool.touch()
    monkeypatch.setattr(adapter.shutil, "which", lambda _name: str(path_tool))
    cache_tool = tmp_path / ".superpowers/cache/powershell-parser/7.6.6/linux-x64/pwsh"
    cache_tool.parent.mkdir(parents=True)
    cache_tool.touch()
    monkeypatch.delenv("VERIQ_POWERSHELL_PATH", raising=False)
    assert adapter.runtime_path() == str(cache_tool)
    monkeypatch.setenv("VERIQ_POWERSHELL_PATH", str(path_tool))
    assert adapter.runtime_path() == str(path_tool)
    monkeypatch.setenv("VERIQ_POWERSHELL_PATH", "relative/pwsh")
    with pytest.raises(adapter.PowerShellError):
        adapter.runtime_path()
    monkeypatch.delenv("VERIQ_POWERSHELL_PATH")
    cache_tool.unlink()
    assert adapter.runtime_path() == str(path_tool)
    monkeypatch.setattr(adapter.shutil, "which", lambda _name: None)
    with pytest.raises(adapter.PowerShellError):
        adapter.runtime_path()


@pytest.mark.parametrize(
    "source,expected",
    [
        ('"hello $(\n#内部真实\n1\n)"\n#外部真实', ["#内部真实", "#外部真实"]),
        (
            '$x = @"\n#普通文本\n$(\n<#内部真实#>\n"#内部字符串"\n)\n"@\n#外部真实',
            ["<#内部真实#>", "#外部真实"],
        ),
    ],
)
def test_powershell_expandable_string_subexpression_uses_official_nested_tokens(
    source: str, expected: list[str]
) -> None:
    """Expandable-string subexpressions contain real syntax.

    Comments from official nested tokens must be counted together with external explanations, while plain string content
    keeps its data identity.
    """
    spans = syntax().comment_ranges(source.encode(), "powershell", "nested.ps1")
    assert [span["text"] for span in spans] == expected


repository_fixture = SUPPORT.repository_fixture


def test_powershell_missing_tool_cli_emits_no_partial_report(
    repository: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """When the real audit process encounters a missing PowerShell tool, it must reject the entire report.

    Even if earlier Python files were counted successfully, a partial coverage result must not be published.
    """
    (repository / "a.py").write_bytes(b"x = 1\n")
    (repository / "b.ps1").write_bytes(b"#real\nWrite-Host 1\n")
    monkeypatch.setenv("VERIQ_POWERSHELL_PATH", str(tmp_path / "missing-pwsh"))
    output = tmp_path / "report.json"
    result = SUPPORT.run_audit_cli(repository, output, tmp_path)
    assert result.returncode == 2
    assert not output.exists()
    assert "runtime unavailable" in result.stderr
    assert "#real" not in result.stderr


def test_powershell_using_module_parse_does_not_execute_module(tmp_path: Path) -> None:
    """When the official parse entry handles using module, it must not execute the referenced module.

    File-writing statements inside the module serve only as auxiliary counterexamples to detect an
    execution-entry replacement.
    """
    marker = tmp_path / "side-effect"
    module = tmp_path / "example.psm1"
    module.write_text(
        f"Set-Content -LiteralPath '{marker}' -Value 'unexpected'\nclass Example {{}}\n",
        encoding="utf-8",
    )
    source = f"using module '{module}'\n#real"
    assert [
        span["text"]
        for span in syntax().comment_ranges(source.encode(), "powershell", "module.ps1")
    ] == ["#real"]
    assert not marker.exists()


def test_powershell_temporary_io_failure_stays_bounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Temporary filesystem faults are also parse uncertainty.

    Arbitrary paths or multi-line private text carried in the exception must not pass through unified
    diagnostics into the audit log.
    """
    adapter = importlib.import_module("comment_powershell")

    def unavailable(**_kwargs: Any) -> Any:
        """The controlled fault replaces only the temporary-directory creation boundary.

        Private error text must not propagate; actual grammar and normal process tests keep using the official
        filesystem and runtime.
        """
        raise OSError("private\n" + "x" * 300)

    monkeypatch.setattr(adapter.tempfile, "mkdtemp", unavailable)
    with pytest.raises(syntax().CommentSyntaxError) as error:
        syntax().comment_ranges(b"#real", "powershell", "sample.ps1")
    assert "private" not in str(error.value)
    assert "\n" not in str(error.value)


def test_powershell_inherited_output_child_cannot_extend_deadline(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """After the real controlling process exits first, a child that inherited output must still be reaped.

    The full parse deadline must not be silently extended while waiting for EOF on the output pipe.
    """
    adapter = importlib.import_module("comment_powershell")
    child = tmp_path / "child.py"
    parent = tmp_path / "parent.py"
    child_pid = tmp_path / "child.pid"
    child.write_text(
        "import os, pathlib, sys, time\n"
        "pid_path = pathlib.Path(sys.argv[1])\n"
        "pending_pid = pid_path.with_suffix('.tmp')\n"
        "pending_pid.write_text(str(os.getpid()))\n"
        "pending_pid.replace(pid_path)\n"
        "time.sleep(8)\n",
        encoding="utf-8",
    )
    parent.write_text(
        "import pathlib, subprocess, sys, time\n"
        "subprocess.Popen([sys.executable, sys.argv[1], sys.argv[2]])\n"
        "while not pathlib.Path(sys.argv[2]).exists(): time.sleep(0.01)\n",
        encoding="utf-8",
    )
    runtime = adapter.runtime_path()
    control = [sys.executable, str(parent), str(child), str(child_pid)]
    original: Callable[[list[str], Path, float, int], bytes] = adapter.run_parser

    def controlled(_arguments: list[str], directory: Path, timeout: float, limit: int) -> bytes:
        """Replace only the launched command with a fast controlled parent and child.

        Official process management and full reply validation remain real, preventing cold-start jitter from
        masking lifecycle defects.
        """
        return original(control, directory, timeout, limit)

    monkeypatch.setattr(adapter, "run_parser", controlled)
    monkeypatch.setattr(adapter, "TIMEOUT_SECONDS", 3)
    started = time.monotonic()
    with pytest.raises(syntax().CommentSyntaxError):
        syntax().comment_ranges(b"#real", "powershell", "a.ps1")
    elapsed = time.monotonic() - started
    assert child_pid.exists(), "controlled child did not start; regression probe is inconclusive"
    assert elapsed < 5, f"three-second parser budget took {elapsed:.3f} seconds"
    _assert_child_stopped(int(child_pid.read_text(encoding="utf-8")), runtime)


def _assert_child_stopped(pid: int, runtime: str) -> None:
    """Verify that the child completed or has exited and awaits reaping on this platform."""
    if os.name == "posix":
        # After process-group termination, the container's PID 1 may not have reaped the zombie record yet;
        # only a child that has exited and can no longer use its output file is allowed.
        state = subprocess.run(
            ["/bin/ps", "-o", "stat=", "-p", str(pid)],
            capture_output=True,
            timeout=10,
            check=False,
        )
        status = state.stdout.strip()
        stopped = (state.returncode == 1 and not status) or (
            state.returncode == 0 and status.startswith(b"Z")
        )
    else:
        state = subprocess.run(
            [
                runtime,
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                f"if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ exit 1 }}",
            ],
            capture_output=True,
            timeout=10,
            check=False,
        )
        stopped = state.returncode == 0
    assert stopped, "parser child survived process cleanup"


@pytest.mark.parametrize("cleanup_complete", [True, False])
def test_powershell_retains_files_when_cleanup_cannot_be_confirmed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, cleanup_complete: bool
) -> None:
    """When the runner cannot confirm all members terminated, it must keep temporary files.

    This avoids deleting source the runtime may still use; a failure that confirms termination cleans the
    directory normally.
    """
    adapter = importlib.import_module("comment_powershell")
    runner = importlib.import_module("comment_powershell_process")
    directory = tmp_path / "parser"
    directory.mkdir()
    monkeypatch.setattr(adapter.tempfile, "mkdtemp", lambda **_kwargs: str(directory))

    def failed(*_args: Any) -> bytes:
        """Inject an unconfirmed-termination state only at the process-management boundary.

        File creation and cleanup still use the official path, avoiding deriving the expected directory policy
        from tested output.
        """
        raise runner.ProcessBudgetError("PowerShell parser cleanup unconfirmed", cleanup_complete)

    monkeypatch.setattr(adapter, "run_parser", failed)
    with pytest.raises(syntax().CommentSyntaxError, match="cleanup unconfirmed"):
        syntax().comment_ranges(b"#real", "powershell", "a.ps1")
    assert directory.exists() is not cleanup_complete
    if not cleanup_complete:
        assert (directory / "source.bin").read_bytes() == b"#real"
