import { EventEmitter } from "node:events";
import type { Page } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";
import { armObserver, ObserverRegistry } from "../src/observers/network.js";

const origin = "https://example.test";

function observe(durationMs: number, expectedCount = 0, signal?: AbortSignal, deadline?: number) {
    return armObserver(
        { id: "window", method: "GET", path: "/", expectedCount, timeoutMs: 50, window: { mode: "FIXED", durationMs } },
        {
            page: new EventEmitter() as unknown as Page,
            apiBaseURL: origin,
            allowedOrigins: [origin],
            registry: new ObserverRegistry(),
            ...(signal ? { signal } : {}),
            ...(deadline === undefined ? {} : { deadline }),
        },
    );
}
afterEach(() => {
    vi.useRealTimers();
});
it.each([0, 60, 220])("compares fixed end with effective timeout when read at %i ms", async (read) => {
    vi.useFakeTimers();
    const handles = [observe(200), observe(50, 0, undefined, Date.now() + 30), observe(50), observe(40)];
    await vi.advanceTimersByTimeAsync(read);
    for (const [index, h] of handles.entries()) {
        const result =
            index < 2
                ? expect(h.finalize()).rejects.toThrow("NETWORK_TIMEOUT")
                : expect(h.finalize()).resolves.toMatchObject({ matchedCount: 0 });
        await Promise.all([result, vi.advanceTimersByTimeAsync(220)]);
        h.dispose();
    }
});
it("includes the endpoint, drops later requests, and honors cancellation first", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const count = observe(50, 1),
        cancelled = observe(200, 0, controller.signal);
    const request = () =>
        count.captureRequest?.(origin, { method: "GET", path: "/", headers: {}, body: null, query: {} });
    vi.advanceTimersByTime(50);
    expect(request()).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(request()).toBeUndefined();
    controller.abort();
    await expect(count.finalize()).resolves.toMatchObject({ matchedCount: 1 });
    await expect(cancelled.finalize()).rejects.toThrow("CANCELLED");
    count.dispose();
    cancelled.dispose();
});
