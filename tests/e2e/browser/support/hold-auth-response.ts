/**
 * A real authentication response must pause before the browser applies headers; Playwright's route.fetch
 * would otherwise modify the same context's cookies early. This barrier forwards the original request
 * through a Node connection to the same local server, sharing neither the browser cookie container nor
 * rewriting authentication content.
 */
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { request as httpRequest } from "node:http";
import type { Page, Route } from "@playwright/test";

type HeldResponse = { status: number; headers: Record<string, string>; body: Buffer };

/**
 * The barrier accepts only explicit authentication paths and methods on the fixed development origin, copies
 * the original request headers and body, and reads the real response with a bound. release may run
 * repeatedly; when the browser has already failed because the product canceled, it only settles the barrier
 * and never calls route.abort manually to fabricate cancellation evidence.
 */
export async function holdAuthResponse(page: Page, pathname: string, method: string) {
    const target = new URL(page.url());
    if (target.hostname !== "127.0.0.1" || target.protocol !== "http:")
        throw new Error("Authentication barrier requires a local test server");
    const origin = target.origin;
    if (!["/api/v1/auth/logout", "/api/v1/setup"].includes(pathname))
        throw new Error("Unsupported authentication barrier path");
    let heldResolve!: (response: HeldResponse) => void;
    let heldReject!: (error: unknown) => void;
    let releaseGate!: () => void;
    let complete!: () => void;
    let captured = false;
    const held = new Promise<HeldResponse>((resolve, reject) => {
        heldResolve = resolve;
        heldReject = reject;
    });
    const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
    });
    const done = new Promise<void>((resolve) => {
        complete = resolve;
    });
    const matches = (url: URL) => url.origin === origin && url.pathname === pathname;
    const handler = async (route: Route) => {
        if (captured || route.request().method() !== method) return route.continue();
        captured = true;
        try {
            const outgoing = route.request();
            const headers = await outgoing.allHeaders();
            const response = await new Promise<HeldResponse>((resolve, reject) => {
                const upstream = httpRequest(outgoing.url(), { method, headers }, (incoming) => {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    incoming.on("data", (chunk: Buffer) => {
                        size += chunk.length;
                        if (size > 1024 * 1024) {
                            incoming.destroy(new Error("Authentication barrier body exceeds limit"));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    incoming.on("error", reject);
                    incoming.on("end", () => {
                        const originalHeaders: Record<string, string> = {};
                        // Playwright carries duplicate header values with newlines, so preserve the original values
                        // and order of same-named server headers, including Set-Cookie; never decompress, parse, or
                        // remove the Cookie header, so the browser only sees these bytes at fulfill time.
                        for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
                            const name = requirePresent(incoming.rawHeaders[index]).toLowerCase();
                            const value = requirePresent(incoming.rawHeaders[index + 1]);
                            originalHeaders[name] =
                                originalHeaders[name] === undefined ? value : originalHeaders[name] + "\n" + value;
                        }
                        if (incoming.statusCode === undefined) {
                            reject(new Error("Authentication barrier received no HTTP status"));
                            return;
                        }
                        resolve({
                            status: incoming.statusCode,
                            headers: originalHeaders,
                            body: Buffer.concat(chunks),
                        });
                    });
                });
                upstream.setTimeout(10_000, () =>
                    upstream.destroy(new Error("Authentication barrier upstream timed out")),
                );
                upstream.on("error", reject);
                upstream.end(outgoing.postDataBuffer() ?? undefined);
            });
            heldResolve(response);
            await gate;
            if (!outgoing.failure()) await route.fulfill(response);
        } catch (error) {
            heldReject(error);
            throw error;
        } finally {
            complete();
        }
    };
    await page.route(matches, handler);
    return {
        held,
        release: async () => {
            releaseGate();
            if (captured) await done;
            await page.unroute(matches, handler);
        },
    };
}
