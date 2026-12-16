import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

test("large Git listings preserve UTF-8 assets and check deleted or ignored dependencies", (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "veriq paths "));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    for (const folder of ["scripts", "packages/contracts", "apps/web/src"])
        mkdirSync(join(cwd, folder), { recursive: true });
    const checker = "scripts/check_ts_boundaries.mjs";
    copyFileSync(new URL("./check_ts_boundaries.mjs", import.meta.url), join(cwd, checker));
    const git = (...args) => execFileSync("git", args, { cwd });
    git("init", "-q");
    writeFileSync(join(cwd, "标 记.svg"), "");
    writeFileSync(join(cwd, "gone.json"), "");
    git("add", ".");
    const oid = git("hash-object", "-w", "标 记.svg").toString().trim();
    const input = Array.from(
        { length: 12000 },
        (_, i) => "100644 " + oid + "\tother/" + "x".repeat(100) + i + "\n",
    ).join("");
    execFileSync("git", ["update-index", "--index-info"], { cwd, input });
    rmSync(join(cwd, "gone.json"));
    writeFileSync(join(cwd, ".gitignore"), "*.svg\n*.json\n");
    writeFileSync(join(cwd, "ignored.json"), "");
    const require = createRequire(new URL("../packages/contracts/package.json", import.meta.url));
    const run = (name) => {
        writeFileSync(join(cwd, "apps/web/src/new.ts"), 'import "../../../' + name + '";');
        return spawnSync(process.execPath, [checker], {
            cwd,
            encoding: "utf8",
            env: { ...process.env, NODE_PATH: join(require.resolve("typescript"), "../../..") },
        });
    };
    const passing = run("标 记.svg");
    assert.equal(passing.status, 0, passing.stderr);
    assert.match(passing.stdout, /1 source files/);
    for (const name of ["ignored.json", "gone.json"]) {
        const failed = run(name);
        assert.equal(failed.status, 1);
        assert.match(failed.stderr, /does not resolve to a Git-visible file/);
    }
});
