import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { HostSession } from "../src/main/auth/session.ts";
import { NativeOAuth } from "../src/main/auth/oauth.ts";
import { transientOAuthStore } from "../src/main/auth/oauth-store.ts";

/**
 * Desktop employee requests must use only the access token held by the host, and the login flow cannot treat a
 * password, Cookie or CSRF as a substitute for native authorization.
 */
test("employee requests use OAuth and never browser credentials", async () => {
    let authorized = false;
    const auth = {
        login: async () => {
            authorized = true;
        },
        accessToken: async () => {
            assert.ok(authorized);
            return "synthetic-access";
        },
        logout: async () => {
            authorized = false;
        },
        cancel: () => {},
    };
    const host = new HostSession(
        {
            fetch: async (url, init) => {
                assert.equal(init?.credentials, "omit");
                const headers = new Headers(init?.headers);
                assert.equal(headers.get("Authorization"), "Bearer synthetic-access");
                assert.equal(headers.has("X-CSRF-Token"), false);
                assert.equal(headers.has("Origin"), false);
                assert.ok(!String(url).endsWith("/login"));
                return Response.json({
                    data: {
                        user: {
                            id: "11111111-1111-4111-8111-111111111111",
                            email: "employee@example.com",
                            displayName: "Employee",
                            disabled: false,
                        },
                        csrfToken: "not-applicable",
                        expiresAt: "2030-01-01T00:00:00Z",
                    },
                });
            },
            clearStorageData: async () => {},
        },
        "https://platform.example",
        undefined,
        auth,
    );
    const session = await host.login();
    assert.equal(session.user.email, "employee@example.com");
    assert.equal("csrfToken" in session, false);
});

/**
 * An unconfigured OAuth must fail before the system browser is started, and an old platform Cookie or arbitrary
 * anonymous configuration cannot make the desktop implicitly fall back to password authorization.
 */
test("missing provider is an explicit failure without opening a browser", async () => {
    let opened = false;
    const auth = new NativeOAuth(
        "https://platform.example",
        async () => Response.json({ code: "OAUTH_NOT_CONFIGURED" }, { status: 503 }),
        { read: async () => undefined, write: async () => {}, clear: async () => {} },
        async () => {
            opened = true;
        },
    );
    await assert.rejects(auth.login(), /OAUTH_NOT_CONFIGURED/);
    assert.equal(opened, false);
});

test("sign-in keeps its existing guidance when OAuth discovery cannot connect", async () => {
    const auth = new NativeOAuth(
        "https://platform.example",
        async () => {
            throw new TypeError("fetch failed");
        },
        { read: async () => undefined, write: async () => {}, clear: async () => {} },
        async () => assert.fail("browser opened"),
    );
    await assert.rejects(auth.login(), /OAUTH_AUTHORIZATION_FAILED/);
});

/**
 * When refresh authorization terminates it must revoke the current window's user, workspace and streams, and a
 * cleared protection store while the UI still retains an authorization summary cannot be treated as normally
 * online.
 */
test("refresh failure invalidates current host state", async () => {
    let invalidations = 0;
    const host = new HostSession(
        { fetch: async () => Response.json({ data: {} }), clearStorageData: async () => {} },
        "https://platform.example",
        () => {
            invalidations++;
        },
        {
            login: async () => {},
            accessToken: async () => {
                throw new Error("OAUTH_SIGN_IN_REQUIRED");
            },
            logout: async () => {},
            cancel: () => {},
        },
    );
    host.user = {
        user: {
            id: "11111111-1111-4111-8111-111111111111",
            email: "old@example.com",
            displayName: "Old",
            disabled: false,
        },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    await assert.rejects(host.cloud({ operation: "getAccount" }), /OAUTH_SIGN_IN_REQUIRED/);
    assert.equal(host.user, undefined);
    assert.equal(host.workspace, undefined);
    assert.equal(invalidations, 1);
});

/**
 * A late refresh failure from an old generation must not clear a later employee's new summary, and UI side effects
 * of a credential failure must be bound to the generation that started the request.
 */
test("late refresh failure cannot invalidate a replacement identity", async () => {
    let reject!: (error: Error) => void;
    const host = new HostSession(
        { fetch: async () => Response.json({ data: {} }), clearStorageData: async () => {} },
        "https://platform.example",
        undefined,
        {
            login: async () => {},
            accessToken: () =>
                new Promise((_resolve, fail) => {
                    reject = fail;
                }),
            logout: async () => {},
            cancel: () => {},
        },
    );
    const denied = assert.rejects(host.cloud({ operation: "getAccount" }), /OAUTH_SIGN_IN_REQUIRED/);
    host.invalidate();
    const current = {
        user: {
            id: "22222222-2222-4222-8222-222222222222",
            email: "new@example.com",
            displayName: "New",
            disabled: false,
        },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    host.user = current;
    reject(new Error("OAUTH_SIGN_IN_REQUIRED"));
    await denied;
    assert.equal(host.user, current);
});

/**
 * When real system encryption capability is missing, both development in-memory records and production durable
 * records must fail, and a plaintext fallback cannot be kept on the grounds that data has not been written to disk.
 */
test("refresh credential storage rejects unavailable OS protection", async () => {
    const store = transientOAuthStore("https://platform.example", {
        isAsyncEncryptionAvailable: async () => false,
        encryptStringAsync: async () => {
            throw new Error("UNEXPECTED_ENCRYPTION");
        },
        decryptStringAsync: async () => {
            throw new Error("UNEXPECTED_DECRYPTION");
        },
    });
    await assert.rejects(requirePresent(store.ensure).call(store), /COOKIE_OS_PROTECTION/);
});
