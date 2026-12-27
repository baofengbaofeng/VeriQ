/**
 * Keep the page alive through cancellation so a late upload is observable
 * even after executeStep has reported its terminal result to the caller.
 */
import { getEventListeners } from "node:events";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createStepContext, executeStep } from "../src/index.js";
import { interruptible } from "../src/context.js";
import { fixture, step } from "./helpers.js";

const upload = step({ id: "up", action: "upload", target: "upload", value: ["one.txt"] });
const files = [{ name: "one.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") }];
let app: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
    app = await fixture();
});
afterAll(async () => app.close());
beforeEach(async () => {
    await app.page.setContent('<input type="file" veriq-id="upload">');
    await app.page.locator("input").evaluate((input) => {
        input.addEventListener("change", () => input.setAttribute("data-changed", "yes"));
    });
});

async function selection() {
    return app.page.locator("input").evaluate(async (input: HTMLInputElement) => ({
        changes: input.hasAttribute("data-changed"),
        files: await Promise.all(Array.from(input.files ?? []).map(async (file) => [file.name, await file.text()])),
    }));
}

it.each(["abort", "return", "deadline", "reject", "ok"])("guards upload after provider %s", async (mode) => {
    const control = new AbortController();
    const deadline = Date.now() + 60000;
    const ctx = createStepContext({
        ...app.options,
        deadline,
        signal: control.signal,
        preservePageOnAbort: true,
        files: async () => {
            if (mode === "abort") control.abort();
            if (mode === "return") queueMicrotask(() => control.abort());
            if (mode === "deadline") vi.spyOn(Date, "now").mockReturnValue(deadline);
            if (mode === "reject") return Promise.reject(undefined);
            return files;
        },
    });
    try {
        const result = await executeStep(upload, ctx);
        await Promise.allSettled(ctx.inFlight ?? []);
        vi.restoreAllMocks();
        expect(await selection()).toEqual(
            mode === "ok" ? { changes: true, files: [["one.txt", "fixture"]] } : { changes: false, files: [] },
        );
        const code = mode === "deadline" ? "BUSINESS_TIMEOUT" : mode === "reject" ? "ACTION_FAILED" : "CANCELLED";
        if (mode === "ok") expect(result.status).toBe("PASSED");
        else expect(result).toMatchObject({ status: code === "CANCELLED" ? "CANCELLED" : "FAILED", errorCode: code });
        expect(ctx.inFlight?.size).toBe(0);
    } finally {
        vi.restoreAllMocks();
        ctx.dispose();
    }
});

it("distinguishes a void result from throwing or rejecting an undefined reason", async () => {
    const control = new AbortController();
    const ctx = { signal: control.signal, inFlight: new Set<Promise<unknown>>() };
    await expect(interruptible(ctx, async () => undefined)).resolves.toBeUndefined();
    await expect(interruptible(ctx, () => Promise.reject(undefined))).rejects.toBeUndefined();
    await expect(
        interruptible(ctx, () => {
            throw undefined;
        }),
    ).rejects.toBeUndefined();
    expect(getEventListeners(control.signal, "abort")).toHaveLength(0);
    expect(ctx.inFlight.size).toBe(0);
});

// A failed provider may throw before it returns a promise. In both cases
// the result must reach the event sink once and leave no pending operation.
for (const reason of [undefined, null, "", 0, new Error("FILE_UNAVAILABLE")]) {
    for (const kind of ["throw", "reject"]) {
        it("reports a provider " + kind + " with reason " + JSON.stringify(String(reason)), async () => {
            const terminal: string[] = [];
            const ctx = createStepContext({
                ...app.options,
                preservePageOnAbort: true,
                files: () => {
                    if (kind === "throw") throw reason;
                    return Promise.reject(reason);
                },
                onEvent: async (event) => {
                    if (event.type === "STEP_FINISHED") terminal.push(event.result.status);
                },
            });
            try {
                expect(await executeStep(upload, ctx)).toMatchObject({
                    status: "FAILED",
                    errorCode: reason instanceof Error ? "FILE_UNAVAILABLE" : "ACTION_FAILED",
                });
                expect(terminal).toEqual(["FAILED"]);
                expect(ctx.inFlight?.size).toBe(0);
                expect(await selection()).toEqual({ changes: false, files: [] });
            } finally {
                ctx.dispose();
            }
        });
    }
}

it.each(["locator", "read"])("keeps a cancelled %s separate from the next authorized operation", async (stage) => {
    const input = app.page.locator("input");
    if (stage === "locator") await input.evaluate((node) => node.removeAttribute("veriq-id"));
    let release!: (value: typeof files) => void;
    const pending = new Promise<typeof files>((resolve) => {
        release = resolve;
    });
    const provider = vi.fn(() => pending);
    const terminal: string[] = [];
    const control = new AbortController();
    const ctx = createStepContext({
        ...app.options,
        signal: control.signal,
        preservePageOnAbort: true,
        files: provider,
        onEvent: async (event) => {
            if (event.type === "STEP_FINISHED") terminal.push(event.result.status);
        },
    });
    try {
        const running = executeStep(upload, ctx);
        await vi.waitFor(() => {
            expect(ctx.inFlight?.size).toBe(1);
            expect(provider).toHaveBeenCalledTimes(stage === "read" ? 1 : 0);
        });
        control.abort();
        expect(await running).toMatchObject({ status: "CANCELLED" });
        expect(ctx.inFlight?.size).toBe(1);
        if (stage === "locator") await input.evaluate((node) => node.setAttribute("veriq-id", "upload"));
        release(files);
        await Promise.allSettled(ctx.inFlight ?? []);
        expect(terminal).toEqual(["CANCELLED"]);
        expect(ctx.inFlight?.size).toBe(0);
        expect(await selection()).toEqual({ changes: false, files: [] });
        expect(provider).toHaveBeenCalledTimes(stage === "read" ? 1 : 0);

        const cleanup = createStepContext({
            ...app.options,
            cleanup: {},
            signal: new AbortController().signal,
            files: async () => files,
        });
        try {
            expect(await executeStep(upload, cleanup)).toMatchObject({ status: "PASSED" });
            expect(await selection()).toEqual({ changes: true, files: [["one.txt", "fixture"]] });
        } finally {
            cleanup.dispose();
        }
    } finally {
        release(files);
        ctx.dispose();
    }
});
