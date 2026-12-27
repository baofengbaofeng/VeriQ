// Preloaded only in a disposable child. The real Worker owns frame parsing, task activation,
// observation, dataset correlation and cancellation throughout these protocol tests.
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { mock } from "node:test";
import { chromium } from "@playwright/test";
import type { DatasetChannel } from "../../src/datasets.ts";
import { inventory } from "../../src/engine.generated.ts";

const execution = new URL("../../src/execution.ts", import.meta.url).href;
registerHooks({
    resolve(specifier, context, next) {
        if (context.parentURL === execution && specifier === "@veriq/runner-sdk/managed")
            return { shortCircuit: true, url: import.meta.url };
        return next(specifier, context);
    },
});

mock.method(chromium, "launch", async () =>
    Object.assign(new EventEmitter(), {
        version: () => inventory.browserVersion,
        close: async () => {},
        newContext: async () => {
            if (process.env.VERIQ_FIXTURE === "reject") throw new Error("private browser details");
            return { close: async () => {}, newPage: async () => new EventEmitter() };
        },
    }),
);

/**
 * Require the caller's real dataset channel before returning a synthetic managed summary.
 */
export async function run(
    _page: unknown,
    artifact: unknown,
    message: { context: object },
    read: DatasetChannel["read"],
) {
    if (artifact !== "fixture" || "_veriqSensitive" in message.context || process.env.VERIQ_CHANNEL)
        throw new Error("Worker exposed private control state");
    const result = await read("orders", { page: 1 }, new AbortController().signal);
    if (!("count" in result) || result.count !== 2) throw new Error("unexpected dataset");
    const summary = {
        businessOutcome: "PASSED",
        retrySafety: "READ_ONLY",
        cleanupStatus: "SKIPPED",
        truncated: false,
        steps: [],
    };
    return { outcome: "PASSED", result, summary };
}
