// Exercise the same two-administrator publication path used by the console.
// Only the caller's disposable installation may receive the loopback test endpoint.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function publishSetting(origin, group, profile) {
    const db = new URL(process.env.VERIQ_DATABASE_URL);
    assert.equal(db.hostname, "127.0.0.1");
    assert.match(db.pathname, /^\/veriq_[a-z0-9_]*test$/);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const path = origin + "/api/v1/";
    async function send(route, headers, data, expected = 200) {
        const result = await fetch(path + route, {
            method: data ? "POST" : "GET",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(data),
            redirect: "error",
        });
        assert.equal(result.status, expected, route + " " + (data?.action ?? ""));
        return result;
    }
    async function login(account) {
        const result = await send("login", { origin }, account);
        const cookies = result.headers.getSetCookie().map((value) => value.split(";")[0]);
        const csrf = cookies.find((value) => value.startsWith("veriq_csrf=")).split("=")[1];
        return { origin, cookie: cookies.join("; "), "x-csrf-token": csrf };
    }
    const admin = { email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD };
    const author = await login(admin);
    const second = { email: randomUUID() + "@example.test", password: "Review " + randomUUID() };
    await send("admin/users", author, { ...second, displayName: "Fixture reviewer", systemAdmin: true }, 201);
    const reviewer = await login(second);
    const route = "admin/config";
    const current = await (await send(route + "?view=groups&group=" + group, author)).json();
    const expectedRevision = current.items[0].revision;
    const change = async (action, fields, headers = author, status = 200) =>
        (
            await send(
                route,
                headers,
                {
                    action,
                    group,
                    expectedRevision,
                    requestId: randomUUID(),
                    reason: "Local integration test",
                    ...fields,
                },
                status,
            )
        ).json();
    if (group === "OAUTH") {
        const { introspectionSecret, ...incomplete } = profile;
        assert.ok(introspectionSecret);
        await change("configure", { profile: incomplete, label: "Missing secret" }, author, 422);
    }
    const { proposalId } = await change("configure", { profile, label: "Local fixture" });
    await change("submit", { proposalId, proposalRevision: "1" });
    await change("approve", { proposalId, proposalRevision: "2" }, reviewer);
    const { revision } = await change("publish", { proposalId, proposalRevision: "3" });
    // Other tests may revoke the original login. Use a new session for teardown.
    return async () => {
        await change("revoke", { expectedRevision: revision }, await login(admin));
    };
}
