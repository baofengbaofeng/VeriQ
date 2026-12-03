"""
Verify the range and counting of pinned tool markers through the actual bridge and audit entry.

Run Vite transformation in isolation to confirm warning differences and raw-token retention.

Inputs contain only synthetic modules, dynamic import expressions are used for transformation, and tests do not
execute these modules.
"""

import json
import os
import pathlib
import subprocess
import tempfile
import types
from unittest import mock

import pytest

from scripts import comment_audit
from tests.acceptance import comment_audit_support

repository_fixture = comment_audit_support.repository_fixture

_ROOT = pathlib.Path(__file__).resolve().parents[2]
_DIRECTIVE = "/* @vite-ignore */"
_BODY = "The caller supplies the module address, dynamic loading keeps it unchanged, and the browser resolves it."
_BODY_ISSUE = "English comment first line must contain 40 to 120 characters"
_RANGE_FIELDS = {
    "start",
    "end",
    "offset",
    "limit",
    "offsetCodePoint",
    "limitCodePoint",
    "text",
}


def test_dynamic_import_directive_keeps_code_denominator(
    repository: pathlib.Path, tmp_path: pathlib.Path
) -> None:
    """
    A repository with only a dynamic import and a pinned marker still has one code line.

    The real audit command must exit due to a zero comment ratio and report no body issues.
    """
    name = "sample.ts"
    output = tmp_path / "audit.json"
    comment_audit_support.write_source(repository, name, f"import({_DIRECTIVE} modulePath);\n")
    result = comment_audit_support.run_audit_cli(repository, output, tmp_path)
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
    assert report["method"] == "syntax-comments-v1"
    assert report["ratio"] == report["observedRatio"] == 0
    assert report["files"] == [{"path": name, "commentLines": 0, "codeLines": 1}]
    assert report["requiresHumanQualityReview"] is True
    assert report["coverageComplete"] is True
    assert report["unsupportedPaths"] == report["violations"] == []
    assert report["passed"] is False

    bridge = comment_audit_support.run_typescript_bridge(repository, [name])
    assert json.loads(bridge.stdout) == {
        name: [
            {
                "start": 1,
                "end": 1,
                "offset": 7,
                "limit": 25,
                "offsetCodePoint": 7,
                "limitCodePoint": 25,
                "text": _DIRECTIVE,
                "codeDirective": "vite-ignore",
            }
        ]
    }


@pytest.mark.parametrize(
    ("newline", "coordinates"),
    [
        pytest.param("\r\n", (28, 51, 27, 50), id="crlf"),
        pytest.param("\r", (26, 46, 25, 45), id="cr"),
        pytest.param("\n", (26, 46, 25, 45), id="lf"),
        pytest.param("\u2028", (26, 46, 25, 45), id="ls"),
        pytest.param("\u2029", (26, 46, 25, 45), id="ps"),
    ],
)
def test_multiline_directive_preserves_coordinates_and_nonempty_lines(
    repository: pathlib.Path, newline: str, coordinates: tuple[int, int, int, int]
) -> None:
    """
    Chinese and supplementary-character prefixes verify UTF16 and code-point positions respectively.

    Three source lines containing the token count as code, while the empty line between them does not.
    """
    name = "sample.mjs"
    directive = newline.join(["/*", "", "\t@vite-ignore", "*/"])
    source = newline.join(['const 名称 = "中😀";', "import(", directive, "modulePath);", ""])
    comment_audit_support.write_source(repository, name, source)
    bridge = comment_audit_support.run_typescript_bridge(repository, [name])
    offset, limit, start_point, end_point = coordinates
    assert json.loads(bridge.stdout) == {
        name: [
            {
                "start": 3,
                "end": 6,
                "offset": offset,
                "limit": limit,
                "offsetCodePoint": start_point,
                "limitCodePoint": end_point,
                "text": directive,
                "codeDirective": "vite-ignore",
            }
        ]
    }
    _assert_counts(repository, name, 0, 6, [])


@pytest.mark.parametrize(
    "directive",
    [
        pytest.param("/*@vite-ignore*/", id="no-whitespace"),
        pytest.param("/*\u00a0\t@vite-ignore\ufeff*/", id="nbsp-tab-bom"),
    ],
)
def test_import_directive_accepts_javascript_whitespace(
    repository: pathlib.Path, directive: str
) -> None:
    """
    The token may have no surrounding whitespace or contain JavaScript-accepted tabs and non-ASCII whitespace.

    The original text must be returned in full.
    """
    name = "sample.js"
    comment_audit_support.write_source(repository, name, f"import({directive} modulePath);")
    bridge = comment_audit_support.run_typescript_bridge(repository, [name])
    (item,) = json.loads(bridge.stdout)[name]
    assert item["text"] == directive
    assert item["codeDirective"] == "vite-ignore"
    _assert_counts(repository, name, 0, 1, [])


@pytest.mark.parametrize(
    ("source", "spelling", "code"),
    [
        pytest.param("import(@ modulePath);", "/* @Vite-ignore */", 1, id="wrong-case"),
        pytest.param("import(@ modulePath);", "/* text @vite-ignore */", 1, id="text-before"),
        pytest.param("import(@ modulePath);", "/* @vite-ignore text */", 1, id="text-after"),
        pytest.param("import(@ modulePath);", "/* @vite-ignore-extra */", 1, id="prefix"),
        pytest.param("import(@ modulePath);", "/* @vite-ignroe */", 1, id="typo"),
        pytest.param("import(@ modulePath);", "/*\u0085@vite-ignore\u0085*/", 1, id="nel"),
        pytest.param("@\n", _DIRECTIVE, 0, id="outside"),
        pytest.param("obj.import(@ modulePath);", _DIRECTIVE, 1, id="method"),
        pytest.param('type T = import(@ "fixture").T;', _DIRECTIVE, 1, id="type-expression"),
        pytest.param('import type @ { T } from "fixture";', _DIRECTIVE, 1, id="type-declaration"),
        pytest.param("import(modulePath @);", _DIRECTIVE, 1, id="after-argument"),
        pytest.param("import(modulePath, @ {});", _DIRECTIVE, 1, id="second-argument"),
        pytest.param("import((@ modulePath));", _DIRECTIVE, 1, id="inside-argument"),
        pytest.param("import(@\nmodulePath);", "// /* @vite-ignore */", 2, id="line-comment"),
    ],
)
def test_unqualified_tool_spelling_remains_an_ordinary_comment(
    repository: pathlib.Path, source: str, spelling: str, code: int
) -> None:
    """
    Only a complete pinned block token in the leading range of the first argument is classified.

    When the spelling or host is unqualified, range structure and ordinary body checks keep their original behavior.
    """
    name = "sample.ts"
    comment_audit_support.write_source(repository, name, source.replace("@", spelling))
    bridge = comment_audit_support.run_typescript_bridge(repository, [name])
    (item,) = json.loads(bridge.stdout)[name]
    assert set(item) == _RANGE_FIELDS
    assert item["text"] == spelling
    _assert_counts(repository, name, 1, code, [1])


def test_literal_markers_are_code_without_comment_ranges(
    repository: pathlib.Path,
) -> None:
    """Identical content inside strings, template static text, regex character classes.

    JSX tag text must not enter ranges.

    The four assignments still occupy four code lines.
    """
    name = "sample.tsx"
    source = (
        f'const string = "{_DIRECTIVE}";\n'
        f"const template = `{_DIRECTIVE}`;\n"
        f"const pattern = /[{_DIRECTIVE}]/;\n"
        f"const jsx = <p>{_DIRECTIVE}</p>;\n"
    )
    comment_audit_support.write_source(repository, name, source)
    bridge = comment_audit_support.run_typescript_bridge(repository, [name])
    assert json.loads(bridge.stdout) == {name: []}
    _assert_counts(repository, name, 0, 4, [])


@pytest.mark.parametrize(
    ("body", "issues"),
    [
        pytest.param(_BODY, [], id="valid-note"),
        pytest.param("too short", [1], id="short-note"),
    ],
)
def test_same_line_ordinary_comment_and_repeated_directives(
    repository: pathlib.Path, body: str, issues: list[int]
) -> None:
    """
    Two qualified tool tokens on the same line keep only one code line.

    An ordinary same-line explanation still enters the comment count separately and decides the gate by body quality.
    """
    name = "sample.ts"
    source = f"import(/* {body} */ {_DIRECTIVE} {_DIRECTIVE} modulePath);\n"
    comment_audit_support.write_source(repository, name, source)
    bridge = comment_audit_support.run_typescript_bridge(repository, [name])
    ranges = json.loads(bridge.stdout)[name]
    assert [item.get("codeDirective") for item in ranges] == [
        None,
        "vite-ignore",
        "vite-ignore",
    ]
    _assert_counts(repository, name, 1, 1, issues)


def test_unknown_role_remains_an_ordinary_comment(
    repository: pathlib.Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    Hand an unknown role to the official audit consumer.

    Confirm that runtime values outside type declarations do not gain exemptions and still mask code and
    validate Chinese body text.
    """
    name = "sample.js"
    comment_audit_support.write_source(repository, name, _DIRECTIVE)
    bridge = comment_audit_support.run_typescript_bridge(repository, [name])
    ranges = json.loads(bridge.stdout)
    ranges[name][0]["codeDirective"] = "unknown"
    boundary = types.SimpleNamespace(check_output=mock.Mock(return_value=json.dumps(ranges)))
    monkeypatch.setattr(comment_audit, "subprocess", boundary)
    report = comment_audit.audit(repository)
    assert report["files"] == [{"path": name, "commentLines": 1, "codeLines": 0}]
    assert report["violations"] == [{"path": name, "line": 1, "reason": _BODY_ISSUE}]
    assert report["passed"] is False


@pytest.mark.parametrize("paths", [["valid.ts", "invalid.ts"], ["invalid.ts", "valid.ts"]])
def test_invalid_syntax_prevents_partial_bridge_output(
    repository: pathlib.Path, paths: list[str]
) -> None:
    """
    A mixed batch containing bad syntax must refuse to publish all ranges.

    Even if a valid dynamic import is read first, half a JSON document must not leak.
    """
    comment_audit_support.write_source(repository, "valid.ts", f"import({_DIRECTIVE} modulePath);")
    comment_audit_support.write_source(repository, "invalid.ts", f"import({_DIRECTIVE} modulePath;")
    with pytest.raises(subprocess.CalledProcessError) as caught:
        comment_audit_support.run_typescript_bridge(repository, paths)
    assert caught.value.returncode == 1
    assert caught.value.stdout == ""
    assert '"invalid.ts":1:' in caught.value.stderr
    assert "TS1005" in caught.value.stderr


def _assert_counts(
    root: pathlib.Path, name: str, comments: int, code: int, issues: list[int]
) -> None:
    """
    Compare hand-computed physical line counts with the official audit report item by item.

    Explanations and code on the same line enter the counts separately, and violation positions should point
    at the actual token.
    """
    report = comment_audit_support.audit(root)
    assert report["files"] == [{"path": name, "commentLines": comments, "codeLines": code}]
    ratio = comments / (comments + code)
    assert report["ratio"] == report["observedRatio"] == ratio
    assert report["passed"] is (ratio > 0.4 and not issues)
    assert report["violations"] == [
        {"path": name, "line": line, "reason": _BODY_ISSUE} for line in issues
    ]


_VITE_TRANSFORM = """
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [vitePath, root, ...paths] = process.argv.slice(1);
let networkAttempts = 0;
const refuseNetwork = () => {
    networkAttempts += 1;
    throw new Error("Network access is disabled for the Vite transformation fixture");
};
net.Server.prototype.listen = refuseNetwork;
net.Socket.prototype.connect = refuseNetwork;

const vite = await import(pathToFileURL(vitePath).href);
const esbuild = createRequire(realpathSync(vitePath))("esbuild");
const logger = vite.createLogger("silent");
const warnings = [];
const errors = [];
const cases = {};
logger.warn = (message) => warnings.push(message);
logger.warnOnce = logger.warn;
logger.error = (message) => errors.push(message);
let server;
try {
    server = await vite.createServer({
        root,
        configFile: false,
        envDir: join(root, "env"),
        envFile: false,
        cacheDir: join(root, "cache"),
        publicDir: false,
        customLogger: logger,
        optimizeDeps: { noDiscovery: true, include: [] },
        server: {
            middlewareMode: true,
            hmr: false,
            ws: false,
            watch: null,
            preTransformRequests: false,
        },
    });
    const startupWarnings = warnings.splice(0);
    if (startupWarnings.length) throw new Error(startupWarnings.join("\\n"));
    for (const path of paths) {
        const earlierWarnings = warnings.length;
        const transformed = await server.transformRequest("/" + path);
        cases[path] = { code: transformed?.code, warnings: warnings.slice(earlierWarnings) };
    }
} finally {
    try {
        await server?.close();
    } finally {
        await esbuild.stop();
    }
}
process.stdout.write(JSON.stringify({ version: vite.version, cases, errors, networkAttempts }));
"""


def test_vite_transform_consumes_exact_dynamic_import_directive(
    tmp_path: pathlib.Path,
) -> None:
    """
    Identical synthetic JS and TS modules go through Vite's public transformation entry.

    Real analysis warnings appear only in negative cases with a missing or rewritten marker.

    Middleware does not listen, configuration and environment paths are confined to the temporary directory, and the
    subprocess receives only an executable search path.
    """
    cases = {
        "exact": f"{_DIRECTIVE} modulePath",
        "absent": "modulePath",
        "extra": "/* extra text @vite-ignore */ modulePath",
        "typo": "/* @vite-ignroe */ modulePath",
    }
    paths: dict[str, str] = {}
    with tempfile.TemporaryDirectory(dir=tmp_path) as directory:
        root = pathlib.Path(directory)
        (root / "env").mkdir()
        for extension, annotation in (("js", ""), ("ts", ": string")):
            for case, argument in cases.items():
                path = f"{case}.{extension}"
                source = f"export const load = (modulePath{annotation}) => import({argument});"
                comment_audit_support.write_source(root, path, source)
                paths[path] = (root / path).resolve().as_posix()
        result = subprocess.run(
            [
                "node",
                "--input-type=module",
                "--eval",
                _VITE_TRANSFORM,
                str(_ROOT / "web/node_modules/vite/dist/node/index.js"),
                str(root),
                *paths,
            ],
            cwd=root,
            env={"PATH": os.environ.get("PATH", os.defpath)},
            capture_output=True,
            check=True,
            timeout=30,
            text=True,
        )
    report = json.loads(result.stdout)
    assert not root.exists()
    assert result.stderr == ""
    assert report["version"] == "6.4.5"
    assert report["errors"] == []
    assert report["networkAttempts"] == 0
    assert set(report["cases"]) == set(paths)
    for path, transformed in report["cases"].items():
        assert transformed["code"]
        if path.startswith("exact."):
            assert transformed["warnings"] == []
            assert transformed["code"].count(_DIRECTIVE) == 1
        else:
            (warning,) = transformed["warnings"]
            assert "The above dynamic import cannot be analyzed by Vite." in warning
            assert paths[path] in warning
