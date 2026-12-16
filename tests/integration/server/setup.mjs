// Run only on an empty disposable schema. Each API gets its own pool and
// reads the operator file independently. No credential enters process arguments.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile, chmod, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";

const db = new URL(process.env.VERIQ_DATABASE_URL);
assert.match(db.pathname, /^\/veriq_setup_(browser|race)(?:_[0-9]+)?_test$/);
assert.equal(db.hostname, "127.0.0.1");
const browserMode = db.pathname.includes("browser");
const bin = join(process.env.CARGO_TARGET_DIR ?? "target", "debug");
const root = await mkdtemp(join(tmpdir(), "veriq-setup-"));
const file = join(root, "installation-secret");
const processes = [];
const random = () => randomBytes(32).toString("hex");
const data = {
    installationSecret: random(),
    email: "First@example.test",
    password: random(),
    displayName: "First Admin",
};
let log = "";
const env = { ...process.env, VERIQ_STORE: root, VERIQ_INSTALLATION_SECRET_FILE: file };
delete env.VERIQ_ADMIN_PASSWORD;
delete env.VERIQ_S3_BUCKET;
function admin(...args) {
    const child = spawnSync(join(bin, "veriq-admin"), args, {
        env: { ...env, VERIQ_ADMIN_PASSWORD: random() },
        encoding: "utf8",
    });
    log += child.stdout + child.stderr;
    return child.status;
}
async function api() {
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const addr = "127.0.0.1:" + socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
    env.VERIQ_ORIGIN ??= "http://" + addr;
    const server = spawn(join(bin, "veriq-server"), ["--listen", addr], { env });
    processes.push(server);
    for (const output of [server.stdout, server.stderr]) output.on("data", (b) => (log += b));
    const url = "http://" + addr;
    for (let i = 0; i < 120; i++) {
        if (server.exitCode !== null) break;
        if (
            await fetch(url + "/ready").then(
                (r) => r.ok,
                () => false,
            )
        )
            return url;
        await sleep(100);
    }
    throw Error("Initialization probe unavailable");
}
delete env.VERIQ_ORIGIN;
const state = async (url) => fetch(url + "/api/v1/setup");
try {
    assert.equal(admin("migrate"), 0);
    const a = await api(),
        b = await api();
    const initial = await state(a);
    assert.equal((await initial.json()).initialized, false);
    assert.match(initial.headers.get("cache-control"), /no-store/);
    const cookie = initial.headers.get("set-cookie").split(";")[0];
    const headers = { origin: a, cookie, "x-csrf-token": cookie.split("=")[1], "content-type": "application/json" };
    const post = (url, patch = {}, override = {}) =>
        fetch(url + "/api/v1/setup", {
            method: "POST",
            headers: { ...headers, ...override },
            body: JSON.stringify({ ...data, ...patch }),
        });
    assert.equal((await post(a)).status, 403);
    await writeFile(file + "-other", data.installationSecret, { mode: 0o600 });
    await symlink(file + "-other", file);
    assert.equal((await post(a)).status, 403);
    await rm(file);
    await writeFile(file, data.installationSecret + "\n", { mode: 0o600 });
    await chmod(file, 0o644);
    assert.equal((await post(a)).status, 403);
    await chmod(file, 0o600);
    for (const override of [{ origin: b }, { cookie: "" }, { "x-csrf-token": random() }])
        assert.equal((await post(a, {}, override)).status, 403);
    assert.equal((await post(b, { installationSecret: random() })).status, 403);
    for (const patch of [
        { password: "short" },
        { email: "a@ci.veriq.invalid" },
        { systemAdmin: true },
        { displayName: " " },
    ])
        assert.equal((await post(a, patch)).status, 422);
    assert.equal((await (await state(b)).json()).initialized, false);
    if (browserMode) {
        const { chromium } = createRequire(resolve("apps/web/package.json"))("@playwright/test");
        const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
        try {
            const page = await browser.newPage({ locale: "en-US" });
            page.setDefaultTimeout(12000);
            await page.goto(a);
            await page.waitForURL(a + "/setup");
            for (const [name, value] of Object.entries(data))
                await page.locator('input[name="' + name + '"]').fill(value);
            const reply = page.waitForResponse(
                (r) => r.url() === a + "/api/v1/setup" && r.request().method() === "POST",
            );
            await page.getByRole("button", { name: "Create administrator" }).click();
            assert.equal((await reply).status(), 201);
            await page.waitForURL(a + "/login");
        } finally {
            await browser.close();
        }
    } else {
        const responses = await Promise.all([post(a), post(b)]);
        assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
        const user = await responses.find((r) => r.ok).json();
        assert.equal(user.email, data.email.toLowerCase());
        assert.equal(user.displayName, data.displayName);
        assert.equal(user.systemAdmin, true);
        assert.equal(user.disabled, false);
        assert.equal(JSON.stringify(user).includes(data.password), false);
    }
    assert.equal((await (await state(b)).json()).initialized, true);
    assert.equal((await post(a)).status, 409);
    assert.notEqual(admin("init", "--email", "second@example.test"), 0);
    const login = await fetch(b + "/api/v1/login", {
        method: "POST",
        body: JSON.stringify({ email: data.email, password: data.password }),
    });
    assert.equal(login.status, 200);
    const actor = await login.json();
    assert.equal(actor.displayName, data.displayName);
    assert.equal(actor.systemAdmin, true);
    assert.equal(actor.workspaces.length, 1);
} finally {
    await Promise.all(
        processes.map(async (server) => {
            if (server.exitCode === null && server.signalCode === null) {
                const closed = once(server, "close");
                server.kill();
                await closed;
            }
        }),
    );
    await rm(root, { recursive: true, force: true });
    assert.ok(!log.includes(data.password) && !log.includes(data.installationSecret));
}
console.log(
    "PASS first installation, secret file, CSRF, administrator and CLI exclusion",
    browserMode ? "React" : "concurrent APIs",
);
