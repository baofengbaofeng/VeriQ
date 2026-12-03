"""Use independent temporary sources to invoke the pinned checkers and formatters.

Verify effective configuration, failure on errors, Chinese runtime content, and second-format stability.

These fixtures do not touch product sources, and tool exit codes come from real subprocesses; release-orchestration stop
ordering is proven separately by the adjacent entry-point acceptance.
"""

import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
DOC = "工具配置夹具通过合法中文常量验证检查结果，无需连接产品数据库或调用任何外部服务。"


def _tool(module: str, *arguments: str) -> subprocess.CompletedProcess[str]:
    """Run the actual tool with the interpreter of the current frozen environment and preserve stdout and exit code.

    This prevents a missing command or a same-named program elsewhere from impersonating the verification result.
    """
    return subprocess.run(
        [sys.executable, "-m", module, *arguments],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def test_pylint_accepts_documented_code_and_rejects_undefined_name(
    tmp_path: pathlib.Path,
) -> None:
    """The same Chinese-documentation fixture first passes checks with valid constants.

    Then a real undefined name is introduced and the specific diagnostic is checked, proving key errors are not hidden.
    """
    source = tmp_path / "quality_fixture.py"
    source.write_text(
        f'"""{DOC}"""\n\nVALUE = "中文业务值"\n',
        encoding="utf-8",
    )
    arguments = ("--rcfile", str(ROOT / "srv/pylintrc"), str(source))
    valid = _tool("pylint", *arguments)
    assert valid.returncode == 0, valid.stdout + valid.stderr
    source.write_text(
        source.read_text(encoding="utf-8") + "RESULT = missing_value\n",
        encoding="utf-8",
    )
    invalid = _tool("pylint", *arguments)
    assert invalid.returncode != 0
    assert "undefined-variable" in invalid.stdout


def test_black_checks_format_preserves_values_and_is_idempotent(
    tmp_path: pathlib.Path,
) -> None:
    """A format error must make the read-only check fail.

    After actual formatting, checks pass again, runtime values and Chinese bytes stay identical, and a second
    write is a no-op.
    """
    source = tmp_path / "format_fixture.py"
    source.write_text(
        f'"""{DOC}"""\n\n'
        "def value():\n    return {'message':'中文业务值','items':[1,2,3]}\n\n"
        "print(value())\n",
        encoding="utf-8",
    )
    arguments = ("--config", str(ROOT / "srv/pyproject.toml"), str(source))
    before = subprocess.run(
        [sys.executable, str(source)],
        capture_output=True,
        check=True,
    )
    invalid = _tool("black", "--check", *arguments)
    assert invalid.returncode == 1, invalid.stdout + invalid.stderr
    formatted = _tool("black", *arguments)
    assert formatted.returncode == 0, formatted.stdout + formatted.stderr
    contents = source.read_bytes()
    after = subprocess.run(
        [sys.executable, str(source)],
        capture_output=True,
        check=True,
    )
    assert after.stdout == before.stdout
    assert "中文业务值".encode() in contents
    assert b"    return" in contents
    assert _tool("black", "--check", *arguments).returncode == 0
    assert _tool("black", *arguments).returncode == 0
    assert source.read_bytes() == contents
