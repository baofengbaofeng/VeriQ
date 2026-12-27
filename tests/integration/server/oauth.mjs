// Isolated issuer with ephemeral signing keys. The server resolves the mapped
// account and scope in MySQL using the same authorization path as password login.
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { generateKeyPairSync, sign, randomUUID, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

import { publishSetting } from "./runtime-settings.mjs";

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const curve = generateKeyPairSync("ec", { namedCurve: "P-256" });
const keys = [pair, curve].map(({ publicKey }, i) => ({
    ...publicKey.export({ format: "jwk" }),
    use: "sig",
    kid: "test" + i,
    alg: i ? "ES256" : "RS256",
}));
const password = randomBytes(32).toString("hex");
const auth = "Basic " + Buffer.from("local:" + password).toString("base64");
let mode = "active",
    calls = 0;
const issuer = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/jwks") return res.end(JSON.stringify({ keys }));
    if (req.url !== "/live" || req.method !== "POST" || req.headers.authorization !== auth) {
        res.writeHead(401);
        return res.end();
    }
    calls++;
    let data = "";
    for await (const chunk of req) data += chunk;
    const token = new URLSearchParams(data).get("token");
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
    if (mode === "error") {
        res.writeHead(503);
        return res.end();
    }
    if (mode === "large") return res.end(" ".repeat(300000));
    if (mode === "confused") claims.sub = "someone-else";
    if (mode === "workspace") claims.workspace_id = randomUUID();
    if (mode === "operation") claims.operations = ["POST /api/v1/logout"];
    if (mode === "scope") claims.scope = "readonly";
    return res.end(JSON.stringify({ ...claims, active: mode !== "revoked" }));
});
issuer.listen(0, "127.0.0.1");
await once(issuer, "listening");
const base = "http://127.0.0.1:" + issuer.address().port;
// Allocate a distinct loopback port for concurrent disposable test schemas.
const slot = createServer();
slot.listen(0, "127.0.0.1");
await once(slot, "listening");
const port = slot.address().port;
await new Promise((resolve) => slot.close(resolve));
const origin = "http://127.0.0.1:" + port;
const config = {
    issuer: base,
    scope: "veriq",
    audience: "veriq-api",
    clientId: "desktop",
    jwksUrl: base + "/jwks",
    introspectionUrl: base + "/live",
    introspectionClientId: "local",
    subjects: { employee: process.argv[2] },
};
const now = Math.floor(Date.now() / 1000);
const claims = {
    iss: base,
    sub: "employee",
    client_id: "desktop",
    aud: config.audience,
    scope: "veriq profile",
    workspace_id: process.argv[4],
    operations: [
        "GET /api/v1/me",
        "GET /api/v1/events",
        "GET /api/v1/workspaces",
        "GET /api/v1/workspaces/{id}",
        "PATCH /api/v1/account/profile",
        "POST /api/v1/audit/desktop-events",
        "POST /api/v1/logout",
    ],
    grant_id: randomUUID(),
    auth_time: now - 2,
    iat: now - 1,
    exp: now + 300,
};
function issue(changes = {}, i = 0) {
    const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const input =
        encode({ alg: keys[i].alg, kid: keys[i].kid, typ: "at+jwt" }) + "." + encode({ ...claims, ...changes });
    return (
        input +
        "." +
        sign("sha256", Buffer.from(input), { key: [pair, curve][i].privateKey, dsaEncoding: "ieee-p1363" }).toString(
            "base64url",
        )
    );
}
const child = spawn(process.argv[3], ["--listen", "127.0.0.1:" + port], {
    env: {
        ...process.env,
        VERIQ_ORIGIN: origin,
        VERIQ_OAUTH: JSON.stringify({ ...config, clientId: "ignored" }),
        VERIQ_INTROSPECTION_SECRET: password,
    },
    stdio: ["ignore", "ignore", "pipe"],
});
let output = "";
child.stderr.on("data", (data) => {
    output += data;
});
const exited = once(child, "exit");
const api = async (path, token, status = 200, body, method = "POST") => {
    const r = await fetch(origin + "/api/v1/" + path, {
        headers: token ? { authorization: "Bearer " + token } : {},
        ...(body ? { method, body: JSON.stringify(body) } : {}),
    });
    assert.equal(r.status, status, path + " status " + r.status);
    return r.json();
};
let disable;
try {
    for (let n = 0; n < 100; n++) {
        if (child.exitCode !== null) throw Error("test API terminated");
        if (
            await fetch(origin + "/ready").then(
                (r) => r.ok,
                () => false,
            )
        )
            break;
        await sleep(100);
    }
    assert.equal((await fetch(origin + "/api/v1/auth/oauth/config")).status, 404);
    disable = await publishSetting(origin, "OAUTH", { ...config, introspectionSecret: password });
    const { issuer: iss, scope, audience, clientId } = config;
    assert.deepEqual(await api("auth/oauth/config"), { issuer: iss, scope, audience, clientId });
    const good = issue();
    const me = await api("me", good);
    assert.equal(me.accountId, process.argv[2]);
    assert.ok(!me.token);
    assert.equal((await api("me", issue({}, 1))).accountId, me.accountId);
    const event = {
        id: randomUUID(),
        action: "recordingOpen",
        outcome: "success",
        occurredAt: new Date().toISOString(),
    };
    const audit = "audit/desktop-events";
    for (let i = 0; i < 2; i++)
        assert.deepEqual(await api(audit, good, 200, { events: [event] }), { accepted: [event.id] });
    await api(audit, issue({ operations: ["GET /api/v1/me"] }), 403, { events: [event] });
    await api(audit, good, 422, { events: [{ ...event, workspaceId: claims.workspace_id }] });
    await api(audit, good, 422, { events: [{ ...event, action: "viewAccount" }] });
    await api(audit, good, 409, { events: [{ ...event, outcome: "failure" }] });
    const before = calls;
    for (const change of [
        { exp: now - 1 },
        { iat: now + 60 },
        { sub: "unknown" },
        { workspace_id: undefined },
        { operations: [] },
        { aud: "another" },
        { scope: "other" },
        { client_id: "wrong" },
        { iss: base + "/evil" },
        { grant_id: "" },
        { auth_time: now + 1 },
    ]) {
        await api("me", issue(change), 401);
    }
    await api("me", good.slice(0, -5) + "AAAAA", 401);
    assert.equal(calls, before);
    for (const variant of ["revoked", "confused", "workspace", "operation", "scope", "error", "large"]) {
        mode = variant;
        await api("me", good, variant === "error" || variant === "large" ? 503 : 401);
    }
    mode = "active";
    // A revoked grant must not apply a mutation even when it belongs to the admin.
    mode = "revoked";
    await api("account/profile", good, 401, { displayName: "must not be saved" }, "PATCH");
    mode = "active";
    assert.equal((await api("me", good)).displayName, me.displayName);
    const wid = me.workspaces[0].workspaceId;
    assert.equal(wid, claims.workspace_id);
    assert.equal((await api("workspaces", good)).total, 1);
    await api("workspaces/" + wid, good);
    const listOnly = issue({ operations: ["POST /api/v1/workspaces/{id}/plans/list"] });
    await api("workspaces/" + wid + "/plans/create", listOnly, 403, {});
    await api("workspaces/" + wid + "/plans/unknown", listOnly, 403, {});
    await api("workspaces/" + wid + "/plans/list", listOnly, 403);
    await api("workspaces/" + randomUUID() + "/plans/list", listOnly, 403, {});
    await api("workspaces/" + randomUUID(), good, 403);
    await api("events?workspaceId=" + randomUUID(), good, 403);
    await api("me", issue({ operations: ["GET /api/v1/events"] }), 403);
    await api("me", issue({ workspace_id: randomUUID() }), 401);
    await api(
        "account/profile",
        issue({ operations: ["GET /api/v1/me"] }),
        403,
        { displayName: "unauthorized" },
        "PATCH",
    );
    assert.equal((await api("me", good)).displayName, me.displayName);
    const reader = await fetch(origin + "/api/v1/events?workspaceId=" + wid, {
        headers: { authorization: "Bearer " + good },
        signal: AbortSignal.timeout(7000),
    });
    assert.equal(reader.status, 200);
    const active = calls;
    mode = "revoked";
    await reader.text();
    assert.ok(calls > active);
    mode = "active";
    await api("logout", good, 200, {});
    await api("me", issue({ exp: now + 450 }), 401);
    await api("account/profile", issue({ exp: now + 500 }), 401, { displayName: "must not be saved" }, "PATCH");
    assert.equal((await api("me", issue({ grant_id: randomUUID() }))).displayName, me.displayName);
    const local = await api("login", null, 200, {
        email: "admin@example.test",
        password: process.env.VERIQ_ADMIN_PASSWORD,
    });
    const observed = await api("admin/audit?source=desktop&q=recordingOpen&actorId=" + me.accountId, local.token);
    assert.ok(
        observed.items.some(
            (row) =>
                row.source === "desktop" &&
                row.workspaceId === null &&
                row.action === "desktop.200.recordingOpen" &&
                Date.parse(row.createdAt) === Date.parse(event.occurredAt),
        ),
    );
    const unseen = issue({ grant_id: randomUUID() });
    await api("account/sessions/revoke", local.token, 200, {});
    await api("me", unseen, 401);
    assert.ok(!output.includes(good) && !output.includes(password));
    console.log("Employee OAuth signatures, live revocation, stream closure and grant family logout passed");
} finally {
    try {
        await disable?.();
    } finally {
        child.kill("SIGTERM");
        await exited;
        issuer.close();
    }
}
