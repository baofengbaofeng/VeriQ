import assert from "node:assert/strict";
import test from "node:test";
import { NativeOAuth } from "../src/main/auth/oauth.ts";
import { HostSession } from "../src/main/auth/session.ts";
import { startOAuthIssuer as fixture } from "./support/oauth-issuer";

test("native browser PKCE flow validates ID token and serializes rotating refresh", async () => {
    const app = await fixture();
    try {
        await app.oauth.login();
        assert.equal((await app.store.read())?.refreshToken, "refresh-first");
        assert.deepEqual(await Promise.all([app.oauth.accessToken(), app.oauth.accessToken()]), [
            "access-refreshed",
            "access-refreshed",
        ]);
        assert.equal(app.counters().refreshes, 1);
        assert.equal((await app.store.read())?.refreshToken, "refresh-rotated");
        await app.oauth.logout();
        assert.equal(app.counters().revoked, 1);
        assert.equal(await app.store.read(), undefined);
    } finally {
        await app.close();
    }
});

test("report reconnect preserves the employee through refresh outages and revokes invalid grants", async () => {
    let failure: "network" | "gateway" | "invalid_grant" | undefined;
    const app = await fixture("normal", async (request, response, url) => {
        if (url.pathname !== "/token" || !failure) return false;
        if (failure === "network") request.socket.destroy();
        if (failure === "gateway") response.writeHead(503, { "Content-Type": "text/plain" }).end("try again");
        if (failure === "invalid_grant") response.writeHead(400).end(JSON.stringify({ error: failure }));
        return true;
    });
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const runId = "22222222-2222-4222-8222-222222222222";
    const operation = { operation: "streamRunReport" as const, params: { workspaceId, runId }, data: {} };
    let requests = 0;
    let invalidations = 0;
    const hostFor = (oauth: NativeOAuth) => {
        const host = new HostSession(
            {
                fetch: async (_url, init) => {
                    requests++;
                    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer access-refreshed");
                    return new Response("event: report\n\n");
                },
                clearStorageData: async () => {},
            },
            app.origin,
            () => invalidations++,
            oauth,
        );
        host.user = {
            user: { id: workspaceId, email: "employee@example.com", displayName: "Employee", disabled: false },
            expiresAt: "2030-01-01T00:00:00Z",
        };
        host.workspace = { id: workspaceId, key: "reports", name: "Reports", role: "OWNER", archived: false };
        return host;
    };
    try {
        await app.oauth.login();
        const host = hostFor(app.oauth);
        const original = await app.store.read();
        assert.equal(original?.refreshToken, "refresh-first");
        for (const mode of ["network", "gateway"] as const) {
            failure = mode;
            await assert.rejects(host.openStream(operation), /STREAM_TRANSPORT_UNAVAILABLE/);
            assert.deepEqual(await app.store.read(), original);
            assert.equal(host.user?.user.email, "employee@example.com");
            assert.equal(host.workspace?.id, workspaceId);
            assert.equal(requests, 0);
            assert.equal(invalidations, 0);
        }
        failure = undefined;
        await host.closeStream(await host.openStream(operation));
        assert.equal(requests, 1);
        assert.equal(app.counters().refreshes, 1);
        assert.equal((await app.store.read())?.refreshToken, "refresh-rotated");

        failure = "invalid_grant";
        const restoredOAuth = new NativeOAuth(app.origin, fetch, app.store, async () => assert.fail("browser opened"));
        const restored = hostFor(restoredOAuth);
        await assert.rejects(restored.openStream(operation), /STREAM_SESSION_CHANGED/);
        assert.equal(await app.store.read(), undefined);
        assert.equal(restored.user, undefined);
        assert.equal(restored.workspace, undefined);
        assert.equal(requests, 1);
        assert.equal(invalidations, 1);
    } finally {
        await app.close();
    }
});

for (const mode of ["state", "nonce"] as const) {
    test(`native browser rejects wrong ${mode} without persisting authorization`, async () => {
        const app = await fixture(mode);
        try {
            await assert.rejects(app.oauth.login(), /OAUTH_/);
            assert.equal(await app.store.read(), undefined);
        } finally {
            await app.close();
        }
    });
}

/**
 * Writing the protection store may wait for system interaction, so cancellation within the write window must still
 * reject sign-in and clear the refresh authorization; the cancellation state cannot be checked only once before
 * the exchange.
 */
test("cancelling during credential persistence cannot complete sign-in", async () => {
    const app = await fixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const save = app.store.write;
    app.store.write = async (value) => {
        entered();
        await gate;
        await save(value);
    };
    try {
        const cancelled = assert.rejects(app.oauth.login(), /OAUTH_CANCELLED/);
        await started;
        app.oauth.cancel();
        release();
        await cancelled;
        assert.equal(await app.store.read(), undefined);
        assert.equal(app.counters().revoked, 1);
    } finally {
        release();
        await app.close();
    }
});

/**
 * The system provider check before authorization starts also belongs to this lifecycle, and an early cancellation
 * must not be lost with the browser then quietly opened or credentials saved.
 */
test("cancelling during OS protection setup is retained", async () => {
    const app = await fixture();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    app.store.ensure = async () => {
        entered();
        await gate;
    };
    try {
        const cancelled = assert.rejects(app.oauth.login(), /OAUTH_CANCELLED/);
        await started;
        app.oauth.cancel();
        release();
        await cancelled;
        assert.equal(await app.store.read(), undefined);
    } finally {
        release();
        await app.close();
    }
});
