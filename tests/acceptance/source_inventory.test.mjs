/**
 * Verify that independent width and comment consumers see the same real Git paths.
 * Untrusted syntax blocks the comment ratio even if another file can be parsed successfully.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { audit } from "../../scripts/comment_audit.mjs";
import { checkSources, sourcePaths } from "../../scripts/line_width.mjs";
import { inventory } from "../../scripts/source_inventory.mjs";
import { ROOT, writeSource } from "./comment_audit_support.mjs";

// An empty index ensures no parser setup or optional dependencies can hide unintended additions.
function repository(t) {
    const root = mkdtempSync(join(tmpdir(), "veriq-inventory-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", "--template=", root]);
    return root;
}

test("the repository ignore rules exclude local data and builds without hiding source fixtures", (t) => {
    const root = repository(t);
    copyFileSync(join(ROOT, ".gitignore"), join(root, ".gitignore"));
    const excluded = [
        "apps/web/node_modules",
        "apps/web/dist/index.html",
        "apps/desktop/out/tauri/index.html",
        "web/dist-desktop/types/entry.d.ts",
        "desktop/desktop-inventory.json",
        "runtime/native/darwin/build/agent",
        "scripts/__pycache__/old.pyc",
        ".venv/pyvenv.cfg",
        ".superpowers/worktree-archives/review.patch",
        "var/veriq/local-evidence/blob",
        ".claude/settings.local.json",
        "deploy/cluster/server.env",
    ];
    const included = [
        ".env.example",
        "deploy/centos/vault.repo",
        "tests/build/example.ts",
        "crates/runtime/agent/src/lib.rs",
        "database/mysql/migrations/0001_initial/up.sql",
        "apps/desktop/src-tauri/Cargo.lock",
        "packages/contracts/src/api.generated.ts",
        "docs/specs/example.md",
    ];
    const result = execFileSync("git", ["-c", "core.excludesFile=", "check-ignore", "--stdin", "-z"], {
        cwd: root,
        input: [...excluded, ...included, ""].join("\0"),
        encoding: "utf8",
    });
    assert.deepEqual(result.split("\0"), [...excluded, ""]);
});

test("both consumers preserve NUL-delimited Git paths and tracked ignored sources", (t) => {
    const root = repository(t);
    const names = ["tracked.cc", "空 格/换\n行.cc", "tests/new.cxx"].sort();
    for (const name of names) writeSource(root, name, "int value;\n");
    execFileSync("git", ["add", "--", "tracked.cc"], { cwd: root });
    writeSource(root, ".gitignore", "tracked.cc\nignored.cc\nnode_modules/\n");
    for (const name of ["ignored.cc", "node_modules/dependency.cc", "README.md", "schema.json"]) {
        writeSource(root, name, "int value;\n");
    }
    assert.deepEqual(sourcePaths(root), names);
    const report = audit(root);
    assert.deepEqual(
        report.unsupportedPaths.map((item) => item.path),
        names,
    );
    assert.deepEqual(report.files, []);
    assert.equal(report.coverageComplete, false);
    assert.equal(report.ratio, null);
});

test("names, native suffixes and extensionless scripts remain in scope for width and ratio", (t) => {
    const root = repository(t);
    const names = [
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
        "deploy/recovery/veriq-recovery",
        "deploy/linux/veriq-agent-delegated",
        "deploy/linux/isolation/build-image",
    ].sort();
    for (const name of names) {
        const comment = name === "style.css" || name === "app.java";
        const prefix = name === "app.rs" ? "//" : name.startsWith("Dockerfile") ? "#" : "";
        if (prefix) {
            writeSource(root, name, prefix + "中".repeat(60) + " ".repeat(2 - prefix.length) + "\n");
            continue;
        }
        writeSource(root, name, `${comment ? `/*${"中".repeat(59)}*/` : "中".repeat(61)}\n`);
    }
    for (const name of ["not-preinstall", "nested/preinstall", "Dockerfilex", "config.gyp", "workflow.yml"]) {
        writeSource(root, name, "int value;\n");
    }
    assert.deepEqual(sourcePaths(root), names);
    assert.deepEqual(
        checkSources(root),
        names.map((name) => [name, 1, 122]),
    );
    const report = audit(root);
    const supported = new Set([
        "app.rs",
        "Dockerfile",
        "Dockerfile.dev",
        "style.css",
        "app.java",
        "index.html",
        "setup.ps1",
        "query.sql",
    ]);
    assert.deepEqual(
        report.unsupportedPaths.map((item) => item.path),
        names.filter((path) => !supported.has(path)),
    );
    assert.ok(report.unsupportedPaths.every((item) => item.reason));
    assert.deepEqual(report.files, [
        { path: "Dockerfile", commentLines: 1, codeLines: 0 },
        { path: "Dockerfile.dev", commentLines: 1, codeLines: 0 },
        { path: "app.java", commentLines: 1, codeLines: 0 },
        { path: "app.rs", commentLines: 1, codeLines: 0 },
        { path: "index.html", commentLines: 0, codeLines: 1 },
        { path: "query.sql", commentLines: 0, codeLines: 1 },
        { path: "setup.ps1", commentLines: 0, codeLines: 1 },
        { path: "style.css", commentLines: 1, codeLines: 0 },
    ]);
});

test("MySQL hints, minus signs and strings do not inflate the explanation count", (t) => {
    const root = repository(t);
    const explanation =
        "This note records the original fields and execution order checked before and after migration.";
    const sql =
        "SELECT /*+ MAX_EXECUTION_TIME(50) */ 9--1;\n-- " +
        explanation +
        "\n\nSELECT '/* 业务文字 */'; #" +
        explanation +
        "\n";
    writeSource(root, "migration.sql", sql);
    const report = audit(root);
    assert.deepEqual(report.files, [{ path: "migration.sql", commentLines: 2, codeLines: 2 }]);
    assert.deepEqual(report.unsupportedPaths, []);
    assert.deepEqual(report.violations, []);
    assert.equal(report.ratio, 0.5);
});

test("only explicitly registered generator outputs are exempt from the ratio and all remain width inputs", (t) => {
    const root = repository(t);
    const generated = [
        "apps/desktop/src/shared/operations.generated.ts",
        "apps/web/src/generated/control-client.ts",
        "crates/contracts/worker/src/engine.rs",
        "crates/server/control/src/protocol.rs",
        "crates/server/control/src/routes.rs",
        "packages/contracts/src/api.generated.ts",
        "packages/contracts/src/generated/control-v1.ts",
        "packages/contracts/src/types.generated.ts",
        "packages/runner-worker/src/engine.generated.ts",
    ];
    const paths = [...generated, "other.generated.cc"].sort();
    for (const name of paths) writeSource(root, name, `${"中".repeat(61)}\n`);
    assert.deepEqual(sourcePaths(root), paths);
    assert.deepEqual(
        checkSources(root),
        paths.map((name) => [name, 1, 122]),
    );
    const report = audit(root);
    assert.deepEqual(report.generatedExclusions, generated);
    assert.deepEqual(
        report.unsupportedPaths.map((item) => item.path),
        ["other.generated.cc"],
    );
    assert.equal(report.ratio, null);
});

// Neither the interpreter line nor a registered path alone is enough evidence for a shell grammar.
for (const name of ["setup.sh", "deploy/recovery/veriq-recovery"]) {
    for (const shebang of ["#!/bin/sh", "#!/usr/bin/env bash"]) {
        test(`recognize CRLF ${shebang} on ${name}`, (t) => {
            const root = repository(t);
            writeSource(root, name, `${shebang}\r\necho value\r\n`);
            writeSource(root, "other.bash", `${shebang}\necho value\n`);
            const report = audit(root);
            assert.deepEqual(report.files, [{ path: name, commentLines: 0, codeLines: 2 }]);
            assert.deepEqual(
                report.unsupportedPaths.map((item) => item.path),
                ["other.bash"],
            );
            assert.equal(report.ratio, null);
            assert.equal(report.passed, false);
        });
    }
}

for (const first of ["", "echo '#!/bin/sh'", "#!/bin/zsh", "#!/bin/bash", "#!/usr/bin/env bash -e", "#!/bin/sh "]) {
    test(`retain unsupported shell input ${JSON.stringify(first)}`, (t) => {
        const root = repository(t);
        writeSource(root, "unknown.sh", `${first}\n`);
        const report = audit(root);
        assert.deepEqual(report.files, []);
        assert.equal(report.unsupportedPaths[0].path, "unknown.sh");
        assert.match(report.unsupportedPaths[0].reason, /shebang/);
        assert.equal(report.coverageComplete, false);
    });
}

test("inventory and width tools work before installing parser packages", (t) => {
    const root = repository(t);
    writeSource(root, "style.css", `/*${"中".repeat(59)}*/\n`);
    writeSource(root, "setup.sh", "#!/bin/sh\n");
    writeSource(root, "sample.java", "class X {}\n");
    writeSource(root, "sample.html", "<p>中文</p>\n");
    writeSource(root, ".gitignore", "/scripts/\n/packages/\n");
    // Resolve modules from a separate copy without node_modules, even if the main checkout is fully installed.
    for (const path of [
        "scripts/line_width.mjs",
        "scripts/source_inventory.mjs",
        "packages/contracts/scripts/display-width.ts",
        "packages/contracts/src/required.ts",
    ]) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        copyFileSync(join(ROOT, path), join(root, path));
    }
    const result = spawnSync(
        process.execPath,
        [
            "--input-type=module",
            "--eval",
            'import {inventory} from "./scripts/source_inventory.mjs";' +
                'import {checkSources} from "./scripts/line_width.mjs";' +
                'console.log(JSON.stringify([inventory(".").length, checkSources(".")]));',
        ],
        { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [4, [["style.css", 1, 122]]]);
});

// Java escapes and inline scripts are parser concerns. A later rejection must remain visible in the denominator.
for (const [path, language, source] of [
    ["sample.java", "java", "//\\u000a class X {}"],
    ["page.html", "html", "<script>hidden_secret</script>"],
]) {
    test(`inventory preserves guarded ${language} files`, (t) => {
        const root = repository(t);
        writeSource(root, path, source);
        assert.deepEqual(inventory(root), [{ path, language, generated: false, unsupportedReason: null }]);
        assert.deepEqual(sourcePaths(root), [path]);
    });
}

test("HTML width includes comment delimiters and wide characters", (t) => {
    const root = repository(t);
    writeSource(root, "width.html", `<!--${"中".repeat(57)}-->`);
    assert.deepEqual(checkSources(root), [["width.html", 1, 121]]);
});
