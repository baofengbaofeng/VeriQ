/**
 * 记录实际创建的临时查询及员工归属，并用原有 HTTP 接口回收仍未关闭的查询。
 */
import type { BrowserContext, Request } from "@playwright/test";

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const queryIdPattern = new RegExp(`^${uuid}$`, "iu");
const queryCollectionPattern = new RegExp(`^/api/v1/workspaces/${uuid}/table-queries$`, "iu");
const queryDetailPattern = new RegExp(`^/api/v1/workspaces/${uuid}/table-queries/${uuid}$`, "iu");
const closedStatuses = [204, 404, 410];

type SessionData = { user?: { id?: string }; csrfToken?: string };

/**
 * Playwright 请求异常可能携带自定义认证头，JSON 解析异常也可能包含响应正文。
 */
async function fixtureOperation<T>(operation: () => Promise<T>, failure: string): Promise<T> {
    try {
        return await operation();
    } catch {
        throw new Error(failure);
    }
}

async function readData<T>(response: { json(): Promise<unknown> }, phase: string): Promise<T | undefined> {
    const envelope = await fixtureOperation(
        async () => (await response.json()) as { data?: T } | null,
        `Temporary table ${phase} response is unreadable`,
    );
    return envelope?.data;
}

export function trackOwnedTableQueries(context: BrowserContext, origin: string, timeout: number) {
    const pending: Promise<void>[] = [];
    const sessions = new Map<string, string>();
    const created = new Map<string, string>();
    const released: { url: string; token: string }[] = [];
    const failures: unknown[] = [];

    const record = async (request: Request, url: URL, action: "session" | "create" | "release") => {
        // 从请求发出时保留等待，退出用例时可能尚未收到已提交的回执。
        const response = await fixtureOperation(
            () => request.response(),
            `Temporary table ${action} response could not be read`,
        );
        if (!response) return;
        if (action === "session") {
            if (!response.ok()) return;
            const data = await readData<SessionData>(response, "session");
            if (typeof data?.user?.id === "string" && typeof data.csrfToken === "string") {
                sessions.set(data.csrfToken, data.user.id);
            }
            return;
        }
        if (action === "release" ? !closedStatuses.includes(response.status()) : response.status() !== 201) return;
        const token = await fixtureOperation(
            () => request.headerValue("x-csrf-token"),
            `Temporary table ${action} request identity could not be read`,
        );
        const path = `${url.origin}${url.pathname}`;
        if (action === "release") {
            if (token) released.push({ url: path, token });
            return;
        }
        const data = await readData<{ id?: unknown }>(response, "creation");
        if (typeof data?.id !== "string" || !queryIdPattern.test(data.id) || !token) {
            throw new Error("Temporary table creation did not return an owned context");
        }
        created.set(`${path}/${data.id}`, token);
    };

    const observe = (request: Request) => {
        const url = new URL(request.url());
        if (url.origin !== origin) return;
        const method = request.method();
        let action: Parameters<typeof record>[2];
        if (
            (method === "GET" && url.pathname === "/api/v1/auth/session") ||
            (method === "POST" && url.pathname === "/api/v1/auth/login")
        ) {
            action = "session";
        } else if (method === "POST" && queryCollectionPattern.test(url.pathname)) {
            action = "create";
        } else if (method === "DELETE" && queryDetailPattern.test(url.pathname)) {
            action = "release";
        } else {
            return;
        }
        pending.push(
            record(request, url, action).catch((error) => {
                failures.push(error);
            }),
        );
    };
    context.on("request", observe);

    return async () => {
        const deadline = performance.now() + timeout;
        const withinBudget = async <T>(phase: string, operation: (milliseconds: number) => Promise<T>) => {
            const remaining = Math.floor(deadline - performance.now());
            if (remaining <= 0) throw new Error(`Temporary table cleanup budget exhausted before ${phase}`);
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                return await Promise.race([
                    fixtureOperation(() => operation(remaining), `Temporary table cleanup ${phase} failed`),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(
                            () => reject(new Error(`Temporary table cleanup budget exhausted during ${phase}`)),
                            remaining,
                        );
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        };

        try {
            // 退出用例后截断新建，之前发出的请求仍有机会交付回执。护栏随本用例的 context 一起销毁。
            await withinBudget("creation guard", () =>
                context.route(
                    (url) => url.origin === origin && queryCollectionPattern.test(url.pathname),
                    (route) => (route.request().method() === "POST" ? route.abort() : route.fallback()),
                ),
            );
        } catch (error) {
            failures.push(error);
        } finally {
            context.off("request", observe);
        }
        try {
            await withinBudget("waiting for existing responses", () => Promise.all(pending));
        } catch (error) {
            failures.push(error);
        }

        const remaining = new Map<string, string>();
        for (const [url, token] of created) {
            const owner = sessions.get(token);
            if (!owner) {
                failures.push(new Error("Temporary table creation could not be associated with an employee"));
                continue;
            }
            if (!released.some((entry) => entry.url === url && sessions.get(entry.token) === owner)) {
                remaining.set(url, owner);
            }
        }

        let confirmedClosed = 0;
        try {
            if (remaining.size) {
                const session = await withinBudget("session request", (timeout) =>
                    context.request.get(`${origin}/api/v1/auth/session`, { timeout }),
                );
                if (!session.ok()) throw new Error(`Temporary table cleanup session returned HTTP ${session.status()}`);
                const data = await withinBudget("session body", () =>
                    readData<SessionData>(session, "cleanup session"),
                );
                for (const [url, owner] of remaining) {
                    try {
                        if (data?.user?.id !== owner || typeof data.csrfToken !== "string") {
                            throw new Error("Temporary table cleanup no longer has the creating employee's session");
                        }
                        const csrfToken = data.csrfToken;
                        const result = await withinBudget("release request", (timeout) =>
                            context.request.delete(url, {
                                headers: { Origin: origin, "X-CSRF-Token": csrfToken },
                                timeout,
                            }),
                        );
                        if (!closedStatuses.includes(result.status())) {
                            throw new Error(`Temporary table cleanup returned HTTP ${result.status()}`);
                        }
                        confirmedClosed++;
                    } catch (error) {
                        failures.push(error);
                        if (performance.now() >= deadline) break;
                    }
                }
            }
        } catch (error) {
            failures.push(error);
        }

        if (failures.length) {
            const unresolved = remaining.size - confirmedClosed;
            const detail =
                unresolved === 1
                    ? "1 confirmed temporary query remains"
                    : `${unresolved} confirmed temporary queries remain`;
            throw new AggregateError(failures, `Failed to release owned temporary tables. ${detail}.`, {
                cause: failures[0],
            });
        }
    };
}
