import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { Download } from "@playwright/test";
import { Downloads } from "../src/downloads.ts";

function mock(chunks: Buffer[]) {
    return {
        createReadStream: async () => Readable.from(chunks),
        cancel: async () => undefined,
    } as unknown as Download;
}

test("download archive limits, atomic completion and extraction by tar", async (t) => {
    const start = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), "veriq-downloads-"));
    t.after(() => {
        process.chdir(start);
        rmSync(dir, { recursive: true, force: true });
    });
    process.chdir(dir);
    mkdirSync("evidence");
    const target = "evidence/downloads.tar";
    const full = new Downloads();
    for (let i = 0; i < 9; i++) full.observe(mock([]));
    assert.equal(await full.archive(), "ARTIFACT_MISSING");
    const large = new Downloads();
    large.observe(mock([Buffer.from("first")]));
    large.observe(mock(Array(32).fill(Buffer.alloc(1024 * 1024))));
    assert.equal(await large.archive(), "ARTIFACT_MISSING");
    assert.ok(!existsSync(target) && !existsSync("evidence/downloads.tmp"));
    const good = new Downloads();
    assert.equal(await good.archive(), undefined);
    good.observe(mock([Buffer.from("one"), Buffer.from("two")]));
    good.observe(mock([]));
    assert.equal(await good.archive(), "ARTIFACT");
    assert.equal(readFileSync(target).length, 2560);
    assert.equal(execFileSync("tar", ["-tf", target]).toString(), "download-1.bin\ndownload-2.bin\n");
    assert.equal(execFileSync("tar", ["-xOf", target, "download-1.bin"]).toString(), "onetwo");
});
