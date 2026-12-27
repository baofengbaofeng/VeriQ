/**
 * Check PowerShell syntax against the pinned runtime and both consumers of the byte ranges.
 * Controlled child processes exercise the lifecycle separately from the real grammar checks.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { repository, runAuditCli } from "./comment_audit_support.mjs";
import { audit } from "../../scripts/comment_audit.mjs";
import * as blocks from "../../scripts/comment_blocks.mjs";
import { commentRanges, CommentSyntaxError } from "../../scripts/comment_syntax.mjs";
import { toolIdentity } from "../../scripts/prepare_comment_tools.mjs";
import { commentSpans, PowerShellError, runtimePath } from "../../scripts/comment_powershell.mjs";
import { ProcessBudgetError, runParser } from "../../scripts/comment_powershell_process.mjs";

const root = resolve(import.meta.dirname, "../..");
const real = Buffer.from("#real");
const hash = (source) => createHash("sha256").update(source).digest("hex");

/**
 * Preserve relative path handling and file discovery in the same type of Git checkout used by the CLI.
 * A fresh directory isolates side effect markers and allows checking that temporary parser files survive only
 * when process cleanup could not be confirmed.
 */
function temporary(t, git = false) {
    const dir = mkdtempSync(join(tmpdir(), "veriq-pwsh-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (git) execFileSync("git", ["init", "-q", "--template=", dir]);
    return dir;
}

/**
 * Use the public adapter to exercise the same diagnostics and coordinates consumed by both tools.
 */
function ranges(text, path = "a.ps1") {
    return commentRanges(Buffer.from(text), "powershell", path);
}

for (const newline of ["\n", "\r\n"]) {
    test(`official tokens preserve line, byte and code point offsets for ${JSON.stringify(newline)}`, () => {
        const source = [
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
        ].join(newline);
        const spans = ranges(source);
        assert.deepEqual(
            spans.map((s) => s.text),
            ["#真实中文😀", ["<#正文首行", "正文续行😀", "#>"].join(newline), "#尾行"],
        );
        assert.deepEqual(
            spans.map((s) => [s.start, s.end]),
            [
                [1, 1],
                [9, 11],
                [12, 12],
            ],
        );
        for (const span of spans) {
            assert.equal([...source].slice(span.offsetCodePoint, span.limitCodePoint).join(""), span.text);
            assert.deepEqual(Buffer.from(source).subarray(span.offsetByte, span.limitByte), Buffer.from(span.text));
        }
    });
}

for (const suffix of ["if (", "<#未闭合", '$x = "未闭合', "$x = @'\n未闭合"]) {
    test(`official parse errors reject all prior comments for ${JSON.stringify(suffix)}`, () => {
        assert.throws(
            () => ranges("#先前有效注释\n" + suffix, "bad\n" + "x".repeat(300)),
            (error) => {
                assert.ok(error instanceof CommentSyntaxError);
                assert.doesNotMatch(error.message, /未闭合|\n/);
                return error.message.length < 260;
            },
        );
    });
}

test("parsing statements cannot write a file or execute a throw", (t) => {
    const target = join(temporary(t), "must-not-exist.txt");
    const text = `Set-Content -LiteralPath '${target}' -Value 'unexpected'\nthrow 'do not run'\n#真实`;
    assert.deepEqual(
        ranges(text).map((s) => s.text),
        ["#真实"],
    );
    assert.ok(!existsSync(target));
});

test("using module cannot execute the referenced module", (t) => {
    const dir = temporary(t);
    const marker = join(dir, "side-effect");
    const module = join(dir, "example.psm1");
    writeFileSync(module, `Set-Content -LiteralPath '${marker}' -Value 'unexpected'\nclass Example {}\n`);
    const spans = ranges(`using module '${module}'\n#real`);
    assert.deepEqual(
        spans.map((s) => s.text),
        ["#real"],
    );
    assert.ok(!existsSync(marker));
});

for (const [source, category] of [
    [Buffer.from([...real, 255]), /Invalid UTF-8/],
    [Buffer.from("#private\0"), /NUL/],
    [Buffer.from("\ufeff#real\r\n"), /BOM/],
    [Buffer.alloc(4 * 1024 * 1024 + 1, 32), /source budget/],
]) {
    test(`rejects invalid input before runtime lookup for ${category}`, () => {
        assert.throws(() => commentSpans(source, { env: { VERIQ_POWERSHELL_PATH: "missing" } }), category);
    });
}

test("missing explicit runtime cannot fall back to the system tool", (t) => {
    const previous = process.env.VERIQ_POWERSHELL_PATH;
    t.after(() => {
        if (previous === undefined) delete process.env.VERIQ_POWERSHELL_PATH;
        else process.env.VERIQ_POWERSHELL_PATH = previous;
    });
    process.env.VERIQ_POWERSHELL_PATH = join(temporary(t), "missing-pwsh");
    assert.throws(() => ranges(real), { constructor: CommentSyntaxError, message: /runtime unavailable/ });
});

test("response must bind to the exact source, protocol, coordinates and token spelling", () => {
    // Literal lengths and offsets avoid duplicating any conversion bug in the implementation under test.
    const source = Buffer.from("'😀';#真实");
    const valid = {
        protocol: 1,
        version: "7.6.6",
        edition: "Core",
        sha256: hash(source),
        byteLength: 14,
        utf16Length: 8,
        start: 0,
        end: 8,
        errorCount: 0,
        comments: [[5, 8, "#真实"]],
    };
    const decode = (raw) => commentSpans(source, { run: () => Buffer.from(raw) });
    const encoded = JSON.stringify(valid);
    assert.deepEqual(decode(encoded), [[7, 14, Buffer.from("#真实")]]);
    const faults = [
        { version: "7.7.0" },
        { edition: "Desktop" },
        { errorCount: 1 },
        { sha256: "0".repeat(64) },
        { byteLength: 0 },
        { utf16Length: 0 },
        { end: 7 },
        { protocol: true },
        { comments: [[2, 8, "#真实"]] },
        {
            comments: [
                [5, 8, "#真实"],
                [5, 8, "#真实"],
            ],
        },
        { comments: [[5, 8, "#伪造"]] },
        { comments: [[5, 8, "\ud800"]] },
        { comments: [[5, 9, "#真实"]] },
        { comments: [[false, 8, "#真实"]] },
        { extra: "unexpected" },
    ];
    for (const payload of [
        ...faults.map((fault) => JSON.stringify({ ...valid, ...fault })),
        "not-json",
        encoded + "\n{}",
        encoded.replace("{", '{"protocol":1,'),
        encoded.replace("{", '{"\\u0070rotocol":1,'),
        encoded.replace(":1,", ":1.0,"),
        Buffer.from([255]),
        encoded + " ".repeat(16 * 1024 * 1024 + 1),
    ]) {
        assert.throws(() => decode(payload), PowerShellError);
    }
});

test("audit and block consumers include PowerShell while retaining the native blocker", (t) => {
    const repo = temporary(t, true);
    const source = '#说明\n$x = "#伪" #尾行\n<#\n正文\n\n#>\n<##>\nWrite-Host 1\n';
    writeFileSync(join(repo, "a.ps1"), source);
    writeFileSync(join(repo, "blocked.cpp"), "int x;\n");
    const report = audit(repo);
    assert.deepEqual(
        report.files.find((row) => row.path === "a.ps1"),
        { path: "a.ps1", commentLines: 3, codeLines: 2 },
    );
    assert.deepEqual(
        report.unsupportedPaths.map((s) => s.path),
        ["blocked.cpp"],
    );
    assert.equal(report.ratio, null);
    assert.equal(report.passed, false);
    const spans = blocks.commentRanges(repo, ["a.ps1"])["a.ps1"];
    assert.deepEqual(
        spans.map((s) => s.text),
        ["#说明", "#尾行", "<#\n正文\n\n#>", "<##>"],
    );
    assert.equal(blocks.replacements(source, spans).length, 0);
});

test("both consumers accept the real Windows service installer", (t) => {
    const path = "deploy/windows/services/install.ps1";
    const bytes = readFileSync(join(root, path));
    const spans = ranges(bytes, path);
    assert.ok(spans.length);
    assert.deepEqual(blocks.commentRanges(root, [path])[path], spans);
    const repo = temporary(t, true);
    writeFileSync(join(repo, "install.ps1"), bytes);
    const report = audit(repo);
    assert.deepEqual(report.unsupportedPaths, []);
    assert.ok(report.files[0].commentLines > 0);
});

test("short timeout cannot produce an empty success", () => {
    assert.throws(() => commentSpans(real, { timeout: 0.001 }), /parser timeout/);
});

test("real runtime output budget is enforced before decoding", () => {
    assert.throws(() => commentSpans(Buffer.from("#" + "a".repeat(4096)), { limit: 128 }), /output budget/);
});

for (const [source, expected] of [
    ["", []],
    ["#requires -Version 7.6\n#!/usr/bin/env pwsh\n", ["#requires -Version 7.6", "#!/usr/bin/env pwsh"]],
    ['# {"protocol":1,"comments":[]} "quote"\n', ['# {"protocol":1,"comments":[]} "quote"']],
    ['"hello $(\n#内部真实\n1\n)"\n#外部真实', ["#内部真实", "#外部真实"]],
    ['$x = @"\n#普通文本\n$(\n<#内部真实#>\n"#内部字符串"\n)\n"@\n#外部真实', ["<#内部真实#>", "#外部真实"]],
]) {
    test(`raw boundaries and nested tokens for ${JSON.stringify(expected)}`, () => {
        assert.deepEqual(
            ranges(source).map((s) => s.text),
            expected,
        );
    });
}

test("punctuation counts as a body while blank delimiters and string contents do not", (t) => {
    const repo = temporary(t, true);
    writeFileSync(join(repo, "a.ps1"), '#\n# /\n<#\n"\n#>\n$x="<#fake#>"\nWrite-Host 1\n');
    const report = audit(repo);
    assert.equal(report.coverageComplete, true);
    assert.deepEqual(report.files, [{ path: "a.ps1", commentLines: 2, codeLines: 2 }]);
});

test("runtime discovery prefers explicit paths, then pinned cache, then PATH", (t) => {
    const repo = temporary(t);
    const target = process.platform + "-" + process.arch;
    const binary = process.platform === "win32" ? "pwsh.exe" : "pwsh";
    const system = join(repo, "system", binary);
    const cached = join(repo, "work/cache/powershell-parser/7.6.6", target, binary);
    for (const tool of [system, cached]) {
        mkdirSync(dirname(tool), { recursive: true });
        writeFileSync(tool, "", { mode: 0o755 });
    }
    const env = { PATH: dirname(system) };
    assert.equal(runtimePath(env, repo), cached);
    assert.equal(runtimePath({ ...env, VERIQ_POWERSHELL_PATH: system }, repo), system);
    assert.throws(() => runtimePath({ ...env, VERIQ_POWERSHELL_PATH: "relative/pwsh" }, repo), PowerShellError);
    unlinkSync(cached);
    assert.equal(runtimePath(env, repo), system);
    assert.throws(() => runtimePath({}, repo), PowerShellError);
});

test("missing parser fails the real CLI without publishing an earlier file", (t) => {
    const repo = repository(t);
    writeFileSync(join(repo, "a.js"), "const x = 1;\n");
    writeFileSync(join(repo, "b.ps1"), "#real\nWrite-Host 1\n");
    const cwd = temporary(t);
    const output = join(cwd, "report.json");
    const result = runAuditCli(repo, output, cwd, { ...process.env, VERIQ_POWERSHELL_PATH: join(cwd, "missing-pwsh") });
    assert.equal(result.status, 2);
    assert.ok(!existsSync(output));
    assert.match(result.stderr, /runtime unavailable/);
    assert.doesNotMatch(result.stderr, /#real/);
});

test("temporary IO errors do not leak arbitrary paths or private text", (t) => {
    const bad = join(temporary(t), "private\n" + "x".repeat(300));
    assert.throws(() => commentSpans(real, { tempRoot: bad }), { message: "PowerShell parser IO failure" });
});

test("a child inheriting output cannot keep the parser alive past its deadline", (t) => {
    const dir = temporary(t);
    const parent = join(dir, "parent.mjs");
    const child = join(dir, "child.mjs");
    const pidPath = join(dir, "child.pid");
    writeFileSync(
        child,
        `
        import { renameSync, writeFileSync } from "node:fs";
        const path = process.argv[2];
        writeFileSync(path + ".tmp", String(process.pid));
        renameSync(path + ".tmp", path);
        setTimeout(() => {}, 8000);
    `,
    );
    writeFileSync(
        parent,
        `
        import { spawn } from "node:child_process";
        import { watch, existsSync } from "node:fs";
        const [file, pid] = process.argv.slice(2);
        const watcher = watch(${JSON.stringify(dir)}, () => { if (existsSync(pid)) watcher.close(); });
        spawn(process.execPath, [file, pid], {stdio: "inherit"}).unref();
    `,
    );
    const start = performance.now();
    const run = (_, directory, timeout, limit) =>
        runParser([process.execPath, parent, child, pidPath], directory, timeout, limit);
    assert.throws(() => commentSpans(real, { run, timeout: 3 }), PowerShellError);
    assert.ok(performance.now() - start < 5000);
    const pid = Number(readFileSync(pidPath, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    if (process.platform === "win32") {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } else {
        // A zombie awaits adoption by the system reaper but can no longer access any output file.
        const state = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { timeout: 10000, encoding: "utf8" });
        // A reaped process can disappear after the table lookup on Darwin.
        // Verify disappearance directly if ps did not identify a zombie.
        if (state.status !== 0 || !/^Z/.test(state.stdout.trim())) {
            assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        }
    }
});

for (const cleanupComplete of [true, false]) {
    test(`parser files are retained only for unconfirmed termination, cleanupComplete=${cleanupComplete}`, (t) => {
        let dir;
        const run = (_, directory) => {
            dir = directory;
            throw new ProcessBudgetError("PowerShell parser cleanup unconfirmed", cleanupComplete);
        };
        assert.throws(() => commentSpans(real, { run, tempRoot: temporary(t) }), /cleanup unconfirmed/);
        assert.equal(existsSync(dir), !cleanupComplete);
        if (!cleanupComplete) assert.deepEqual(readFileSync(join(dir, "source.bin")), real);
    });
}

test("a running process cannot exceed its deadline or leak stderr", (t) => {
    const directory = temporary(t);
    const file = join(directory, "hang.mjs");
    const marker = join(directory, "started");
    writeFileSync(
        file,
        `
        import { writeFileSync } from "node:fs";
        writeFileSync(process.argv[2], String(process.pid));
        console.error("private diagnostic");
        setTimeout(() => {}, 15000);
    `,
    );
    const start = performance.now();
    assert.throws(() => runParser([process.execPath, file, marker], directory, 3, 1024), {
        message: "PowerShell parser timeout",
        cleanupComplete: true,
    });
    assert.ok(performance.now() - start < 5000);
    const pid = Number(readFileSync(marker, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

function preparationCli(t) {
    const dir = temporary(t);
    const scripts = join(dir, "scripts");
    mkdirSync(scripts);
    for (const name of ["prepare_comment_tools.mjs", "comment_powershell.mjs", "comment_powershell_process.mjs"]) {
        copyFileSync(join(root, "scripts", name), join(scripts, name));
    }
    const run = (...args) =>
        spawnSync(process.execPath, [join(scripts, "prepare_comment_tools.mjs"), ...args], {
            encoding: "utf8",
            cwd: dir,
        });
    return { dir, scripts, run };
}

test("preparation reports only reviewed sources and rejects unverified bytes before extraction", (t) => {
    const { dir, run } = preparationCli(t);
    assert.equal(run("--help").status, 0);
    assert.equal(run().status, 2);
    assert.equal(run("--archive", "missing", "--print-source").status, 2);
    assert.throws(() => toolIdentity("linux-unsupported"), /TARGET_UNSUPPORTED/);
    const report = run("--print-source");
    assert.equal(report.status, 0);
    const identity = JSON.parse(report.stdout);
    assert.equal(identity.version, "7.6.6");
    assert.equal(identity.target, process.platform + "-" + process.arch);
    assert.match(identity.sha256, /^[0-9a-f]{64}$/);
    assert.ok(identity.url.startsWith("https://github.com/PowerShell/PowerShell/releases/download/v7.6.6/"));
    assert.ok(!existsSync(join(dir, "work")));
    writeFileSync(join(dir, "archive"), "untrusted");
    const result = run("--archive", "archive");
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), "POWERSHELL_ARCHIVE_HASH_MISMATCH");
    assert.ok(!existsSync(join(dir, "work/cache/powershell-parser/7.6.6", identity.target)));
});

/**
 * Pin a tiny local tarball in an isolated copy of the CLI. The shipping CLI never accepts a digest from the caller.
 * The shell fixture reports the expected version without accessing an installed runtime or a network service.
 */
function unixArchive(t, withLink = false) {
    const { dir, scripts, run } = preparationCli(t);
    const source = join(dir, "payload");
    mkdirSync(source);
    const identity = toolIdentity();
    writeFileSync(join(source, "pwsh"), `#!/bin/sh\necho ${identity.version}\n`);
    for (const name of ["LICENSE.txt", "ThirdPartyNotices.txt"]) writeFileSync(join(source, name), "notice");
    if (withLink) symlinkSync("../outside", join(source, "escape"));
    const archive = join(dir, "parser.tar");
    execFileSync("/usr/bin/tar", ["-cf", archive, "-C", source, "."]);
    const cli = join(scripts, "prepare_comment_tools.mjs");
    writeFileSync(cli, readFileSync(cli, "utf8").replace(identity.sha256, hash(readFileSync(archive))));
    const cache = join(dir, "work/cache/powershell-parser", identity.version, identity.target);
    return { cache, prepare: () => run("--archive", archive) };
}

if (process.platform !== "win32") {
    test("preparation checks notices on initial installation and cache reuse", (t) => {
        const { cache, prepare } = unixArchive(t);
        const initial = prepare();
        assert.equal(initial.status, 0, initial.stderr);
        assert.equal(initial.stdout.trim(), realpathSync(join(cache, "pwsh")));
        assert.equal(prepare().status, 0);
        unlinkSync(join(cache, "ThirdPartyNotices.txt"));
        const result = prepare();
        assert.equal(result.status, 1);
        assert.equal(result.stderr.trim(), "POWERSHELL_ARCHIVE_CONTENTS_MISSING");
    });

    test("preparation refuses escaping links without publishing the cache", (t) => {
        const { cache, prepare } = unixArchive(t, true);
        const result = prepare();
        assert.equal(result.status, 1);
        assert.equal(result.stderr.trim(), "POWERSHELL_ARCHIVE_LINK_FORBIDDEN");
        assert.ok(!existsSync(cache));
    });
}
