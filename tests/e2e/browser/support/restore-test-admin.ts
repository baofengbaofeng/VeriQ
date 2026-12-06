/**
 * This helper restores only the original administrator created by the authentication regression itself; the
 * caller must first end the barriers it owns. Normal GUI flows do not operate accounts through this entry.
 * Restoration uses a backup administrator already created by the test and an independent Cookie container; it
 * creates no privileged principal and does not share or overwrite the signed-in session of the page under test.
 */
import { Client, type Dispatcher } from "undici";
import { CookieJar } from "tough-cookie";
import { withCleanup } from "./case-profile-cleanup";

/**
 * Restoration parameters come from fixed test preconditions and identifiers of accounts created by this test;
 * the target's initial permission is known to be true, and a role read on the spot is not accepted as the
 * expected ground truth. The password is used only in the independent login request body and is never written
 * to diagnostics; the origin and identity are explicitly supplied by the caller owning the test.
 */
export interface TestAdminRecovery {
    origin: string;
    targetId: string;
    targetEmail: string;
    backupEmail: string;
    backupPassword: string;
}

/**
 * Each request sends only a fixed path through a client bound to a single origin, with no redirect or retry
 * interceptors installed; the total timeout covers the response body, not just waiting for headers. Cookies
 * are handled by a mature in-memory container, the HTTP status is verified before the body, and low-level
 * parsing and network errors never enter reports carrying authentication content.
 */
async function responseData(
    client: Client,
    jar: CookieJar,
    origin: string,
    path: string,
    method: "GET" | "POST" | "PATCH",
    phase: string,
    csrf?: string,
    data?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
    let response: Dispatcher.ResponseData;
    try {
        response = await client.request({
            path,
            method,
            idempotent: false,
            headers: {
                Cookie: jar.getCookieStringSync(origin + path),
                ...(csrf ? { Origin: origin, "X-CSRF-Token": csrf } : {}),
                ...(data ? { "Content-Type": "application/json" } : {}),
            },
            body: data ? JSON.stringify(data) : undefined,
            signal: AbortSignal.timeout(5_000),
            headersTimeout: 5_000,
            bodyTimeout: 5_000,
        });
    } catch {
        throw new Error(`Test admin recovery ${phase}: request failed`);
    }
    let value: unknown;
    await withCleanup(
        async () => {
            if (response.statusCode !== 200)
                throw new Error(`Test admin recovery ${phase}: HTTP ${response.statusCode}`);
            try {
                value = await response.body.json();
            } catch {
                throw new Error(`Test admin recovery ${phase}: invalid JSON`);
            }
            try {
                const cookies = response.headers["set-cookie"] ?? [];
                for (const cookie of Array.isArray(cookies) ? cookies : [cookies])
                    jar.setCookieSync(cookie, origin + path);
            } catch {
                throw new Error(`Test admin recovery ${phase}: invalid cookie`);
            }
        },
        async () => {
            // Even a non-success status must close the unread response stream, settling the client only after
            // the close event to prevent leftover redirect bodies or interrupted connections.
            try {
                await response.body.dump({ limit: 64 * 1024 });
            } catch {
                throw new Error(`Test admin recovery ${phase}: response cleanup failed`);
            }
        },
    );
    if (value === null || typeof value !== "object" || !("data" in value))
        throw new Error(`Test admin recovery ${phase}: missing data`);
    const result = value.data;
    if (result === null || typeof result !== "object" || Array.isArray(result))
        throw new Error(`Test admin recovery ${phase}: invalid data`);
    return result as Record<string, unknown>;
}

/**
 * The independent session first handshakes and signs in the existing backup administrator with anonymous CSRF,
 * then restores the known initial role to the fixed target; any phase error fails closed.
 * The public Node client does not create a Playwright request context, so the native runner collects no
 * recovery credentials; normal GUI tracing is unaffected.
 * The factory exists only so the regression can observe release of the real client and in-memory container;
 * all low-level cleanup diagnostics are redacted uniformly before entering the existing error settler.
 */
export async function restoreTestAdmin(
    options: TestAdminRecovery,
    createResources: (origin: string) => { client: Client; jar: CookieJar } = (origin) => ({
        client: new Client(origin, { maxResponseSize: 64 * 1024 }),
        jar: new CookieJar(),
    }),
): Promise<void> {
    try {
        const parsed = new URL(options.origin);
        if (
            parsed.origin !== options.origin ||
            !["http:", "https:"].includes(parsed.protocol) ||
            (parsed.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.targetId)
        )
            throw new Error("Invalid recovery endpoint");
    } catch {
        throw new Error("Test admin recovery: invalid endpoint");
    }
    let resources: ReturnType<typeof createResources>;
    try {
        resources = createResources(options.origin);
    } catch {
        throw new Error("Test admin recovery: client creation failed");
    }
    const { client, jar } = resources;
    await withCleanup(
        async () => {
            const setup = await responseData(client, jar, options.origin, "/api/v1/setup", "GET", "setup");
            const setupCsrf = setup.csrfToken;
            if (typeof setupCsrf !== "string" || !setupCsrf) throw new Error("Test admin recovery setup: missing CSRF");
            // The anonymous handshake token is used only for login; after authentication use the new token in
            // the response. Cookies for both requests are actually maintained by this independent context.
            const login = await responseData(
                client,
                jar,
                options.origin,
                "/api/v1/auth/login",
                "POST",
                "login",
                setupCsrf,
                { email: options.backupEmail, password: options.backupPassword },
            );
            const user = login.user;
            if (
                user === null ||
                typeof user !== "object" ||
                Array.isArray(user) ||
                !("id" in user) ||
                typeof user.id !== "string" ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id) ||
                !("email" in user) ||
                user.email !== options.backupEmail ||
                !("displayName" in user) ||
                typeof user.displayName !== "string" ||
                !user.displayName ||
                !("disabled" in user) ||
                user.disabled !== false
            )
                throw new Error("Test admin recovery login: unexpected principal");
            const loginCsrf = login.csrfToken;
            if (typeof loginCsrf !== "string" || !loginCsrf) throw new Error("Test admin recovery login: missing CSRF");
            // Login returns only ordinary user fields, so read account permissions in the same independent
            // session and bind them strictly to the known backup email and the principal just signed in.
            const account = await responseData(
                client,
                jar,
                options.origin,
                "/api/v1/account",
                "GET",
                "account",
                loginCsrf,
            );
            if (
                account.id !== user.id ||
                account.email !== options.backupEmail ||
                typeof account.displayName !== "string" ||
                !account.displayName ||
                account.disabled !== false ||
                account.systemAdmin !== true
            )
                throw new Error("Test admin recovery account: unexpected principal");
            // Restore only this test's known account's initial role; the patch response must also confirm the
            // same identifier and email, never mistaking another user's success body for completed restoration.
            const restored = await responseData(
                client,
                jar,
                options.origin,
                `/api/v1/admin/users/${options.targetId}`,
                "PATCH",
                "role restore",
                loginCsrf,
                { systemAdmin: true },
            );
            if (
                restored.id !== options.targetId ||
                restored.email !== options.targetEmail ||
                restored.systemAdmin !== true
            )
                throw new Error("Test admin recovery role restore: unexpected target");
        },
        () =>
            withCleanup(
                async () => {
                    try {
                        await client.destroy();
                    } catch {
                        throw new Error("Test admin recovery: client cleanup failed");
                    }
                },
                async () => {
                    try {
                        jar.removeAllCookiesSync();
                    } catch {
                        throw new Error("Test admin recovery: cookie cleanup failed");
                    }
                },
            ),
    );
}
