import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { openTrace } from "../src/diagnostics/trace.ts";

/**
 * The native entry uses the official Trace server but does not launch the default browser; the test first
 * generates a readable Trace with a matching real Chromium, then checks that reads outside the private copy
 * directory are rejected, that closing stops listening, and that the original evidence bytes are unchanged.
 */
test(
    "native trace callback owns its file root and closes without launching an OS viewer",
    { timeout: 30000 },
    async () => {
        const root = await mkdtemp("/tmp/veriq-native-trace-test-");
        const path = join(root, "original.zip"),
            controller = new AbortController();
        const browser = await chromium.launch({
            headless: true,
        });
        let opened: Promise<void> | undefined;
        try {
            const context = await browser.newContext();
            await context.tracing.start({ snapshots: true });
            const page = await context.newPage();
            await page.setContent("<h1>Native Trace proof</h1>");
            await context.tracing.stop({ path });
            await context.close();
            const original = await readFile(path);
            let ready!: (url: string) => void;
            const address = new Promise<string>((resolve) => {
                ready = resolve;
            });
            opened = openTrace(path, controller.signal, (url) => ready(url));
            const origin = await Promise.race([
                address,
                opened.then(() => {
                    throw new Error("Trace stopped before ready");
                }),
            ]);
            const response = await fetch(origin);
            assert.equal(response.status, 200);
            const actual = new URL(response.url);
            assert.match(actual.pathname, /^\/[0-9a-f]{32}\/trace\/index.html$/);
            const trace = new URL(requirePresent(actual.searchParams.get("trace")), actual);
            const served = await fetch(trace);
            assert.equal(served.status, 200);
            assert.deepEqual(Buffer.from(await served.arrayBuffer()), original);
            const rootResponse = await fetch(actual.origin);
            assert.equal(rootResponse.status, 404);
            assert.equal((await rootResponse.text()).includes("trace.zip"), false);
            assert.equal((await fetch(actual.origin + "/invalid/trace/index.html")).status, 404);
            const outside = new URL("file?path=" + encodeURIComponent("/etc/passwd"), actual);
            assert.equal((await fetch(outside)).status, 403);
            controller.abort();
            await opened;
            await assert.rejects(fetch(origin));
            assert.deepEqual(await readFile(path), original);
        } finally {
            controller.abort();
            await opened;
            await browser.close();
            await rm(root, { recursive: true, force: true });
        }
    },
);
