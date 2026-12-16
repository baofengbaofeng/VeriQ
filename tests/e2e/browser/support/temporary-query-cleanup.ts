/**
 * Temporary queries register only same-origin real creation receipts from this page, read the full body
 * independently, and deliver it unchanged; a navigation cancel must not lose an identifier the server
 * already committed.
 */
import type { APIResponse, Page, Response, Route } from "@playwright/test";
import { withCleanup } from "./case-profile-cleanup.js";

const uuid = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const identifier = new RegExp(`^${uuid}$`);
const creation = new RegExp(`^/api/v1/workspaces/${uuid}/table-queries$`);
const detail = new RegExp(`^/api/v1/workspaces/${uuid}/table-queries/${uuid}$`);
const closedStatuses = [204, 404, 410];
type Identity = { accountId?: string };

/**
 * Playwright request errors may contain authentication headers, and JSON parse failures may quote the body;
 * cleanup publishes only fixed phases and statuses and never retains the original error chain.
 */
async function safe<T>(operation: () => Promise<T>, message: string): Promise<T> {
    try {
        return await operation();
    } catch {
        throw new Error(message);
    }
}
async function data<T>(response: { json(): Promise<unknown> }): Promise<T | undefined> {
    return safe(async () => (await response.json()) as T, "Temporary query response is unreadable");
}

export async function installTemporaryQueryCleanup(page: Page, origin: string, timeout = 20_000) {
    const contexts = new Map<string, { owner: string; token: string }>();
    const owners = new Map<string, string>();
    const releases: { url: string; token: string }[] = [];
    const pending = new Set<Promise<void>>();
    const failures: unknown[] = [];
    let closed = false;
    let closing: Promise<void> | undefined;
    const matches = (url: URL) => url.origin === origin && creation.test(url.pathname);
    const tracked = (operation: Promise<void>) => {
        const settled = operation
            .catch((failure) => {
                failures.push(failure);
            })
            .finally(() => pending.delete(settled));
        pending.add(settled);
        return settled;
    };
    const observed = (response: Response) => {
        const request = response.request();
        const url = new URL(request.url());
        if (url.origin !== origin) return;
        if (request.method() === "DELETE" && detail.test(url.pathname) && closedStatuses.includes(response.status())) {
            void tracked(
                (async () => {
                    const token = await safe(
                        () => request.headerValue("x-csrf-token"),
                        "Temporary query release identity is unreadable",
                    );
                    if (token) releases.push({ url: url.origin + url.pathname, token });
                })(),
            );
        } else if (
            response.ok() &&
            ((request.method() === "GET" && url.pathname === "/api/v1/me") ||
                (request.method() === "POST" && url.pathname === "/api/v1/login"))
        ) {
            void tracked(
                (async () => {
                    // Navigation can discard the body of a completed /me request. This
                    // observer only warms the cache. On a miss, the creation handler
                    // rechecks /me with the exact outgoing cookies before accepting a receipt.
                    const identity = await data<Identity>(response).catch(() => undefined);
                    if (!identity) return;
                    const token = await safe(async () => {
                        if (request.method() === "GET")
                            return /(?:^|;\s*)veriq_csrf=([^;]+)/.exec(
                                (await request.headerValue("cookie")) ?? "",
                            )?.[1];
                        const cookies = await response.headerValues("set-cookie");
                        return cookies
                            .find((value) => value.startsWith("veriq_csrf="))
                            ?.split(";")[0]
                            ?.slice("veriq_csrf=".length);
                    }, "Temporary query identity cookie is unreadable");
                    if (typeof identity?.accountId === "string" && token) owners.set(token, identity.accountId);
                })(),
            );
        }
    };
    const handler = async (route: Route) => {
        const outgoing = route.request();
        if (outgoing.method() !== "POST") return route.fallback();
        if (closed) return route.abort();
        await tracked(
            (async () => {
                // Manual installation can happen after sign-in; verify the employee with the creation request's
                // own Cookie, and never infer creation ownership from another current session.
                const token = await safe(
                    () => outgoing.headerValue("x-csrf-token"),
                    "Temporary query creation identity is unreadable",
                );
                let owner = token ? owners.get(token) : undefined;
                if (!owner && token) {
                    const cookie = await safe(
                        () => outgoing.headerValue("cookie"),
                        "Temporary query creation identity is unreadable",
                    );
                    if (cookie) {
                        const identity = await safe(
                            () =>
                                page.request.get(origin + "/api/v1/me", {
                                    headers: { Cookie: cookie },
                                    timeout,
                                }),
                            "Temporary query creating employee could not be verified",
                        );
                        if (identity.ok()) owner = (await data<Identity>(identity))?.accountId;
                        if (typeof owner === "string") owners.set(token, owner);
                    }
                }
                const response = await safe(
                    () => route.fetch({ maxRedirects: 0, maxRetries: 0, timeout }),
                    "Temporary query creation request failed",
                );
                await withCleanup(
                    async () => {
                        const body = await safe(() => response.body(), "Temporary query creation body is unreadable");
                        if (response.status() === 200) {
                            const receipt = await data<{ id?: unknown }>({
                                json: async () => JSON.parse(body.toString("utf8")),
                            });
                            if (typeof receipt?.id !== "string" || !identifier.test(receipt.id) || !token || !owner)
                                throw new Error("Temporary query creation has no confirmed employee or context");
                            const url = new URL(outgoing.url());
                            contexts.set(`${url.origin}${url.pathname}/${receipt.id}`, { owner, token });
                        }
                        if (!outgoing.failure() && !page.isClosed())
                            await safe(
                                () => route.fulfill({ response, body }),
                                "Temporary query receipt delivery failed",
                            );
                    },
                    () => safe(() => response.dispose(), "Temporary query response disposal failed"),
                );
            })().catch(async (failure) => {
                if (!outgoing.failure() && !page.isClosed())
                    await safe(() => route.abort(), "Temporary query failed response could not be closed");
                throw failure;
            }),
        );
    };
    await page.route(matches, handler);
    page.on("response", observed);
    const close = async () => {
        closed = true;
        const deadline = performance.now() + timeout;
        const within = async <T>(phase: string, operation: (milliseconds: number) => Promise<T>): Promise<T> => {
            const remaining = Math.floor(deadline - performance.now());
            if (remaining <= 0) throw new Error(`Temporary query cleanup budget exhausted before ${phase}`);
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                return await Promise.race([
                    safe(() => operation(remaining), `Temporary query cleanup ${phase} failed`),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(
                            () => reject(new Error(`Temporary query cleanup budget exhausted during ${phase}`)),
                            remaining,
                        );
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        };
        try {
            if (!page.isClosed())
                await within("creation guard", () =>
                    page.route(matches, (route) =>
                        route.request().method() === "POST" ? route.abort() : route.fallback(),
                    ),
                );
            while (pending.size)
                await within("existing responses", async () => {
                    await Promise.all([...pending]);
                });
        } catch (failure) {
            failures.push(failure);
        }
        page.off("response", observed);
        try {
            if (!page.isClosed()) await within("route removal", () => page.unroute(matches, handler));
        } catch (failure) {
            failures.push(failure);
        }
        const remaining = [...contexts].filter(
            ([url, context]) =>
                !releases.some((release) => release.url === url && owners.get(release.token) === context.owner),
        );
        let confirmed = 0;
        try {
            if (remaining.length) {
                const cookies = await within("session cookies", () => page.context().cookies(origin + "/api/v1/me"));
                const token = cookies.find(({ name }) => name === "veriq_csrf")?.value;
                const cookie = cookies.map(({ name, value }) => name + "=" + value).join("; ");
                const response = await within("session request", (timeout) =>
                    page.request.get(origin + "/api/v1/me", { timeout, headers: { Cookie: cookie } }),
                );
                if (!response.ok())
                    throw new Error(`Temporary query cleanup session returned HTTP ${response.status()}`);
                const identity = await within("session body", () => data<Identity>(response));
                for (const [url, context] of remaining) {
                    try {
                        if (identity?.accountId !== context.owner || !token)
                            throw new Error("Temporary query cleanup no longer has the creating employee's session");
                        const response: APIResponse = await within("release request", (timeout) =>
                            page.request.delete(url, {
                                headers: { Cookie: cookie, Origin: origin, "X-CSRF-Token": token },
                                timeout,
                            }),
                        );
                        if (!closedStatuses.includes(response.status()))
                            throw new Error(
                                `Temporary query cleanup returned HTTP ${response.status()}` +
                                    (response.status() === 403 ? " FORBIDDEN" : ""),
                            );
                        confirmed++;
                    } catch (failure) {
                        failures.push(failure);
                        if (performance.now() >= deadline) break;
                    }
                }
            }
        } catch (failure) {
            failures.push(failure);
        }
        if (failures.length)
            throw new AggregateError(
                failures,
                `Temporary query receipt or cleanup failed. ${remaining.length - confirmed} confirmed contexts remain.`,
                { cause: failures[0] },
            );
    };
    return () => (closing ??= close());
}
