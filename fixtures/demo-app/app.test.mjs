import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { request } from "node:https";
import { createServer } from "node:net";
import { once } from "node:events";
import { start } from "./app.mjs";
import { Store, token } from "./store.mjs";
async function ports() {
    const servers = await Promise.all(
        [0, 1].map(async () => {
            const s = createServer().listen(0, "127.0.0.1");
            await once(s, "listening");
            return s;
        }),
    );
    return servers.map((s) => {
        const p = s.address().port;
        s.close();
        return p;
    });
}
function config(t) {
    const root = mkdtempSync(join(tmpdir(), "veriq-employee-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return {
        VERIQ_DEMO_DATABASE: join(root, "data.sqlite"),
        VERIQ_DEMO_PORT: "0",
        VERIQ_DEMO_BUSINESS_TOKEN: token(),
        VERIQ_DEMO_FIXTURE_TOKEN: token(),
        VERIQ_DEMO_MAINTENANCE_TOKEN: token(),
    };
}
test("ordinary employee demo preserves token, session, cleanup tombstone and restart", async (t) => {
    const env = config(t);
    const one = await start(env);
    const url = "http://127.0.0.1:" + one.port;
    const auth = { Authorization: "Bearer " + env.VERIQ_DEMO_BUSINESS_TOKEN };
    const fixture = { Authorization: "Bearer " + env.VERIQ_DEMO_FIXTURE_TOKEN };
    const fields = {
        workspaceId: "w",
        caseExecutionId: "c",
        attemptNo: 1,
        idempotencyKey: "w:c:1",
        namespace: "first",
    };
    try {
        assert.equal((await fetch(url + "/")).status, 200);
        assert.equal((await fetch(url + "/me")).status, 401);
        assert.equal((await fetch(url + "/me", { headers: auth })).status, 200);
        const login = await fetch(url + "/login", {
            method: "POST",
            body: JSON.stringify({ token: env.VERIQ_DEMO_BUSINESS_TOKEN }),
        });
        const cookie = login.headers.get("set-cookie").split(";")[0];
        assert.deepEqual(await (await fetch(url + "/me", { headers: { cookie } })).json(), { id: "editor" });
        const cleanup = { method: "POST", headers: fixture, body: JSON.stringify(fields) };
        assert.equal((await fetch(url + "/cleanup", { ...cleanup, headers: auth })).status, 403);
        assert.equal((await fetch(url + "/cleanup", cleanup)).status, 200);
    } finally {
        one.close();
    }
    const two = await start(env);
    try {
        const r = await fetch("http://127.0.0.1:" + two.port + "/prepare", {
            method: "POST",
            headers: fixture,
            body: JSON.stringify({ ...fields, input: { name: "A" }, ttlSeconds: 30 }),
        });
        assert.equal(r.status, 409);
    } finally {
        two.close();
    }
});
test("separate HTTPS sites enforce origin, browser binding, one-time codes, expiry and employee writes", async (t) => {
    const env = config(t);
    const [p1, p2] = await ports();
    const app = "https://127.0.0.1:" + p1,
        idp = "https://localhost:" + p2;
    const cert = env.VERIQ_DEMO_DATABASE + ".crt",
        key = cert + ".key";
    writeFileSync(
        cert + ".cnf",
        "[req]\ndistinguished_name=dn\nx509_extensions=test\n[dn]\n[test]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n",
    );
    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-config",
            cert + ".cnf",
            "-keyout",
            key,
            "-out",
            cert,
        ],
        { stdio: "ignore" },
    );
    const ca = readFileSync(cert),
        password = token(),
        username = "employee-demo";
    let now = 0;
    Object.assign(env, {
        VERIQ_DEMO_BROWSER_LOGIN_APP_ORIGIN: app,
        VERIQ_DEMO_BROWSER_LOGIN_IDP_ORIGIN: idp,
        VERIQ_DEMO_BROWSER_LOGIN_CERT: cert,
        VERIQ_DEMO_BROWSER_LOGIN_KEY: key,
        VERIQ_DEMO_BROWSER_LOGIN_USERNAME: username,
        VERIQ_DEMO_BROWSER_LOGIN_PASSWORD: password,
    });
    const server = await start(env, undefined, () => now);
    t.after(() => server.close());
    const send = (url, headers = {}, body) =>
        new Promise((resolve, reject) => {
            const req = request(url, { family: 4, agent: false, ca, headers, method: body ? "POST" : "GET" }, (res) => {
                let data = "";
                res.setEncoding("utf8");
                res.on("data", (b) => (data += b));
                res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, data }));
            });
            req.on("error", reject);
            req.end(body);
        });
    const startFlow = async () => {
        const entry = await send(app + "/");
        assert.equal(entry.status, 302);
        const cookie = entry.headers["set-cookie"][0].split(";")[0];
        const signin = entry.headers.location;
        assert.equal(new URL(signin).origin, idp);
        assert.equal((await send(signin)).status, 200);
        const state = new URL(signin).searchParams.get("state");
        const login = (origin, pass) =>
            send(
                idp + "/browser-login/login",
                { origin, "content-type": "application/x-www-form-urlencoded" },
                new URLSearchParams({ state, username, password: pass }).toString(),
            );
        assert.equal((await login(app, password)).status, 403);
        assert.equal((await login(idp, "invalid")).status, 401);
        const reply = await login(idp, password);
        assert.equal(reply.status, 303);
        return { cookie, callback: reply.headers.location };
    };
    const expired = await startFlow();
    now += 61000;
    assert.equal((await send(expired.callback, { cookie: expired.cookie })).status, 403);
    const prepare = {
        workspaceId: "w",
        caseExecutionId: "c",
        attemptNo: 2,
        idempotencyKey: "w:c:2",
        namespace: "employees",
        input: { name: "new" },
        ttlSeconds: 60,
    };
    assert.equal(
        (
            await send(
                app + "/prepare",
                { authorization: "Bearer " + env.VERIQ_DEMO_FIXTURE_TOKEN },
                JSON.stringify(prepare),
            )
        ).status,
        200,
    );
    for (const name of ["one", "two"]) {
        const { callback, cookie } = await startFlow();
        assert.equal((await send(callback)).status, 403);
        const session = await send(callback, { cookie });
        assert.equal(session.status, 303);
        assert.equal(session.headers.location, "/");
        assert.equal((await send(callback, { cookie })).status, 403);
        const set = session.headers["set-cookie"][1];
        assert.match(set, /Secure; HttpOnly/);
        assert.doesNotMatch(set, /Domain/);
        const headers = { cookie: set.split(";")[0] };
        assert.deepEqual(JSON.parse((await send(app + "/me", headers)).data), { id: "editor" });
        assert.equal(
            (await send(app + "/employees", headers, JSON.stringify({ namespace: prepare.namespace, name }))).status,
            200,
        );
    }
    const list = await send(app + "/employees?namespace=employees", {
        authorization: "Bearer " + env.VERIQ_DEMO_BUSINESS_TOKEN,
    });
    assert.deepEqual(
        JSON.parse(list.data).items.map((x) => x.name),
        ["one", "two"],
    );
});

test("Node client verifies the demo lifecycle and masks unsuccessful requests", async (t) => {
    const env = config(t);
    const service = await start(env);
    t.after(() => service.close());
    const url = "http://127.0.0.1:" + service.port;
    const run = (base, build = "development") =>
        promisify(execFile)(
            process.execPath,
            [
                fileURLToPath(new URL("../integration/node/lifecycle.mjs", import.meta.url)),
                "--workspace",
                "w",
                "--base-url",
                base,
                "--build-sha",
                build,
                "--probe-contract",
            ],
            { env },
        );
    assert.match((await run(url)).stdout, /idempotent cleanup/);
    for (const [base, build] of [[url, "wrong"], [url + "/path"], [url + "?key=x"], ["http://example.org"]]) {
        await assert.rejects(
            run(base, build),
            (e) =>
                e.code === 1 &&
                e.stdout === "" &&
                e.stderr.trim() === "HTTP example failed. Check configuration and business state before retrying.",
        );
    }
});

test("table prefix preserves demo retries and employees", (t) => {
    const { VERIQ_DEMO_DATABASE: file } = config(t);
    writeFileSync(file, "", { mode: 0o600 });
    const data = { namespace: "legacy", idempotencyKey: "original", ttlSeconds: 300 };
    const initial = new Store(file);
    const receipt = initial.prepare(data);
    const { id } = initial.create(data.namespace, "example");
    initial.db.exec(
        "ALTER TABLE veriq_fixtures RENAME TO fixtures; " +
            "ALTER TABLE veriq_employees RENAME TO employees; PRAGMA user_version=0",
    );
    initial.db.close();
    for (let i = 0; i < 2; i++) {
        const store = new Store(file);
        try {
            assert.deepEqual(store.prepare(data), receipt);
            assert.equal(store.employees(data.namespace).items[0].id, id);
        } finally {
            store.db.close();
        }
    }
});
