import assert from "node:assert/strict";
import test from "node:test";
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
 * 保护库写入可能等待系统交互，写入窗口内取消仍必须拒绝登录并清理刷新授权，不能只在兑换之前检查一次取消状态。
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
 * 授权开始前的系统提供者检查同样属于本次生命周期，早期取消不能丢失并在随后悄悄打开浏览器或保存凭据。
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
