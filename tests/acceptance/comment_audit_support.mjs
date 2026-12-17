/**
 * Isolate Git enumeration and the public audit command without copying installed compiler or grammar packages.
 * Source strings retain their original line terminators and supplementary characters on disk.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");
export const LONG =
    "Comment audit keeps real syntax ranges and checks each first line length without polluting code counts";
export const LENGTH_ERROR = "English comment first line must contain 40 to 120 characters";
export const SEPARATORS = ["\n", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"];

/**
 * Give each test its own checkout and confine all writable fixtures to that checkout or its temporary parent.
 * Ignore only the testing infrastructure so that old, new, generated and ignored source can be tested independently.
 */
export function repository(t) {
    const parent = mkdtempSync(join(tmpdir(), "veriq-audit-"));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const root = join(parent, "checkout");
    execFileSync("git", ["init", "-q", "--template=", root]);
    writeSource(root, ".gitignore", "scripts/\npackages/\nnode_modules/\n");
    mkdirSync(join(root, "scripts"));
    for (const name of readdirSync(join(ROOT, "scripts"))) {
        if (/^(?:source_inventory|comment_\w+)\.mjs$/.test(name)) {
            copyFileSync(join(ROOT, "scripts", name), join(root, "scripts", name));
        }
    }
    for (const dependency of ["node_modules", "packages/compiler/node_modules/typescript"]) {
        const target = join(root, dependency);
        mkdirSync(dirname(target), { recursive: true });
        symlinkSync(realpathSync(join(ROOT, dependency)), target, "junction");
    }
    return root;
}

/**
 * Write a synthetic source without altering embedded CRLFs, invalid bytes or a missing final newline.
 */
export function writeSource(root, name, source) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
    return path;
}

/**
 * Capture the actual JSON bridge protocol including diagnostics from rejected batches.
 */
export function runBridge(root, paths) {
    return spawnSync(process.execPath, ["scripts/comment_ranges.mjs"], {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify(paths),
    });
}

/**
 * Start from an independent directory to ensure the script location determines the repository being scanned.
 */
export function runAuditCli(root, output, cwd = dirname(root), env = process.env) {
    return spawnSync(process.execPath, [join(root, "scripts/comment_audit.mjs"), "--output", output], {
        cwd,
        env,
        encoding: "utf8",
    });
}

/**
 * Check the complete line accounting contract against hand-counted rows for a single supported source.
 */
export function assertCounts(report, path, commentLines, codeLines, issues = []) {
    const ratio = commentLines / (commentLines + codeLines);
    assert.deepEqual(report.files, [{ path, commentLines, codeLines }]);
    assert.equal(report.ratio, ratio);
    assert.equal(report.observedRatio, ratio);
    assert.equal(report.coverageComplete, true);
    assert.deepEqual(report.unsupportedPaths, []);
    assert.deepEqual(
        report.violations,
        issues.map((line) => ({ path, line, reason: LENGTH_ERROR })),
    );
    assert.equal(report.passed, ratio > 0.4 && issues.length === 0);
}
