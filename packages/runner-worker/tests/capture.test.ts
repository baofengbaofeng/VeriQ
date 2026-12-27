import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BrowserContext } from "@playwright/test";
import { strFromU8, strToU8, zipSync, unzipSync } from "fflate";
import { Capture } from "../src/capture.ts";

test(
    "managed traces preserve business values and remove headers, protected values and cookies before " +
        "publication",
    async (t) => {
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
        const secret = "sample-42/+";
        const variants = [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")];
        const nested = variants.map((key) => ({ ["prefix-" + key]: 1, [key + "-suffix"]: 2 }));
        const context = {
            cookies: async () => [{ value: "private-session" }],
            tracing: {
                start: async (opts: { screenshots: boolean }) => assert.equal(opts.screenshots, true),
                stop: async ({ path }: { path: string }) =>
                    writeFileSync(
                        path,
                        zipSync({
                            "trace.trace": strToU8(
                                JSON.stringify({
                                    type: "after",
                                    result: [value, "private-session", "invoice-42"],
                                }) + "\n",
                            ),
                            "trace.network": strToU8(
                                JSON.stringify({
                                    headers: [{ name: "Authorization", value: "Bearer confidential" }],
                                }),
                            ),
                            "resources/duplicate.json": strToU8(`{"order":"${secret}","order":"invoice-42"}`),
                            "resources/body.json": strToU8(
                                JSON.stringify({
                                    nested,
                                    overlap: secret,
                                    order: "invoice-42",
                                    access_token: "private-token",
                                }),
                            ),
                        }),
                    ),
            },
        } as unknown as BrowserContext;
        const capture = new Capture(context);
        capture.protect(["sample", secret, "type", value]);
        await capture.start();
        await capture.stop();
        assert(!existsSync("evidence/trace.zip"));
        assert(await capture.publish({ expected: "invoice-42", actual: value, nested }));
        assert(!existsSync("tmp/recording.zip"));
        const files = unzipSync(readFileSync("evidence/trace.zip"));
        for (const bytes of Object.values(files))
            assert.doesNotMatch(strFromU8(bytes), /private-session|fixture-credential|confidential|private-token/);
        for (const bytes of Object.values(files))
            for (const key of variants) assert(!strFromU8(bytes).includes(key));
        const resource = (name: string) => JSON.parse(strFromU8(files[name] ?? new Uint8Array()));
        assert.equal(resource("trace.trace").type, "after");
        assert.deepEqual(
            resource("resources/body.json").nested,
            variants.map(() => "[REDACTED]"),
        );
        assert.equal(resource("resources/body.json").overlap, "[REDACTED]");
        assert.match(strFromU8(files["resources/veriq-case-result.json"] ?? new Uint8Array()), /invoice-42/);
    },
);

test("a parsed resource that cannot be cleaned withholds the entire trace", async (t) => {
    const start = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), "veriq-clean-failure-"));
    t.after(() => {
        process.chdir(start);
        rmSync(dir, { recursive: true, force: true });
    });
    process.chdir(dir);
    mkdirSync("tmp");
    mkdirSync("evidence");
    const resource = "[".repeat(25000) + "1" + "]".repeat(25000);
    const capture = new Capture({
        cookies: async () => [],
        tracing: {
            start: async () => {},
            stop: async ({ path }: { path: string }) =>
                writeFileSync(path, zipSync({ "resources/body.json": strToU8(resource) })),
        },
    } as unknown as BrowserContext);
    await capture.start();
    await capture.stop();
    assert.equal(await capture.publish(), false);
    assert(!existsSync("evidence/trace.zip"));
    assert(!existsSync("tmp/recording.zip"));
});
