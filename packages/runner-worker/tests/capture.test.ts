import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BrowserContext } from "@playwright/test";
import { strFromU8, strToU8, zipSync, unzipSync } from "fflate";
import { Capture } from "../src/capture.ts";

test("managed traces preserve business values and remove headers, protected values and cookies before publication", async (t) => {
    const start = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), "veriq-capture-"));
    t.after(() => {
        process.chdir(start);
        rmSync(dir, { recursive: true, force: true });
    });
    process.chdir(dir);
    mkdirSync("tmp");
    mkdirSync("evidence");
    const value = "fixture-credential";
    const context = {
        cookies: async () => [{ value: "private-session" }],
        tracing: {
            start: async (opts: { screenshots: boolean }) => assert.equal(opts.screenshots, true),
            stop: async ({ path }: { path: string }) =>
                writeFileSync(
                    path,
                    zipSync({
                        "trace.trace": strToU8(
                            JSON.stringify({ type: "after", result: [value, "private-session", "invoice-42"] }) + "\n",
                        ),
                        "trace.network": strToU8(
                            JSON.stringify({ headers: [{ name: "Authorization", value: "Bearer confidential" }] }),
                        ),
                        "resources/body.json": strToU8(
                            JSON.stringify({ order: "invoice-42", access_token: "private-token" }),
                        ),
                    }),
                ),
        },
    } as unknown as BrowserContext;
    const capture = new Capture(context);
    capture.protect({ secret: value });
    await capture.start();
    await capture.stop();
    assert(!existsSync("evidence/trace.zip"));
    assert(await capture.publish({ expected: "invoice-42", actual: value }));
    assert(!existsSync("tmp/recording.zip"));
    const files = unzipSync(readFileSync("evidence/trace.zip"));
    for (const bytes of Object.values(files))
        assert.doesNotMatch(strFromU8(bytes), /private-session|fixture-credential|confidential|private-token/);
    assert.match(strFromU8(files["resources/veriq-case-result.json"] ?? new Uint8Array()), /invoice-42/);
});
