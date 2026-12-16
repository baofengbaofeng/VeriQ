// Run from the repository root with node --test tests/contracts/logging/sources.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import baseline from "./baseline.json" with { type: "json" };

import { normalize } from "./verify.mjs";

function capture(script, channel) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: new URL("../../../", import.meta.url),
        encoding: "utf8",
        env: { ...process.env, LOG_LEVEL: "NOTICE" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(channel === "stderr" ? result.stdout : result.stderr, "");
    return result[channel].trimEnd().split("\n").map(normalize);
}

test("Frozen 49dd5d4b Runtime diagnostics are isolated on stderr", () => {
    const actual = capture(
        `
        import { getLogger, withDiagnosticContext, diagnosticFetch } from "./fixtures/logging/runtime-reference.ts";
        await withDiagnosticContext(async () => {
            const log = getLogger("agent");
            log.debug("skip");
            log.notice("agent.started", { deviceCode: "hidden" });
            for (const status of [204, 429, 0]) {
                const signal = status ? undefined : AbortSignal.abort();
                await diagnosticFetch(async () => {
                    if (!status) throw new Error("hidden");
                    return new Response(null, { status });
                }, "runtime.resource", "https://control.example/?private=hidden", { signal }).catch(() => {});
            }
        });`,
        "stderr",
    );
    assert.deepEqual(actual, baseline.runtime);
});

for (const source of ["web", "desktop.renderer"]) {
    test(`${source} console, traced fetch and cancellation`, () => {
        const actual = capture(
            `
            import assert from "node:assert/strict";
            import { installBrowserDiagnostics } from "./apps/web/src/transport/browser-logging.ts";
            import { tracedFetch } from "./apps/web/src/transport/traced-fetch.ts";
            const target = Object.assign(new EventTarget(), { console: { log: (line) => console.log(line) } });
            installBrowserDiagnostics("${source}", target);
            target.console.debug("skip");
            target.console.warn("see /api/private?q=hidden");
            target.dispatchEvent(new Event("unhandledrejection"));
            for (const status of [204, 429, 0]) {
                globalThis.fetch = async (url, { headers }) => {
                    assert.equal(headers.get("x-trace-id"), "a".repeat(32));
                    assert.match(headers.get("x-cspanid"), /^[a-f0-9]{16}$/);
                    if (!status) throw new Error("hidden");
                    return new Response(null, { status, headers: { "x-cspanid": "D".repeat(16) } });
                };
                const options = { headers: { "x-trace-id": "A".repeat(32) } };
                if (!status) options.signal = AbortSignal.abort();
                await tracedFetch("web.api.json", "/private?hidden", options).catch(() => {});
            }`,
            "stdout",
        );
        assert.deepEqual(actual, baseline[source]);
    });
}
