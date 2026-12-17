import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createServer as https } from "node:https";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { Store, Problem, check, text, object, digest, equal } from "./store.mjs";
import { BrowserLogin } from "./browser-login.mjs";

const files = new Map(
    [
        ["/", ["index.html", "text/html"]],
        ["/demo.js", ["demo.js", "application/javascript"]],
        ["/openapi.json", ["openapi.json", "application/json"]],
    ].map(([name, [file, type]]) => [name, [readFileSync(new URL(file, import.meta.url)), type]]),
);
const roles = ["editor", "fixture-service", "maintenance"];
function allowed(data, keys) {
    check(Object.keys(data).every((k) => keys.includes(k)));
}
function one(query, key) {
    const values = query.getAll(key);
    check(values.length === 1);
    return values[0];
}
function fixture(store, data, prepare) {
    const keys = ["workspaceId", "caseExecutionId", "namespace", "idempotencyKey"];
    check(keys.every((k) => text(data[k])));
    allowed(data, keys.concat(prepare ? ["attemptNo", "input", "ttlSeconds"] : ["attemptNo", "cleanupToken"]));
    check(
        [1, 2].includes(data.attemptNo) &&
            data.idempotencyKey === [data.workspaceId, data.caseExecutionId, data.attemptNo].join(":"),
    );
    if (!prepare) {
        check(!("cleanupToken" in data) || text(data.cleanupToken));
        return store.cleanup(data.idempotencyKey, data.namespace, data.cleanupToken);
    }
    check(
        object(data.input) &&
            text(data.input.name) &&
            Object.keys(data.input).length === 1 &&
            Number.isInteger(data.ttlSeconds) &&
            data.ttlSeconds >= 1 &&
            data.ttlSeconds <= 604800,
    );
    return store.prepare(data);
}
async function employee(ctx, { store, tokens, build, controls }, browserLogin) {
    const { req, res, url, cookies, body } = ctx;
    const path = url.pathname,
        q = url.searchParams;
    const identity = () => {
        if (browserLogin?.active(cookies)) return "editor";
        const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        const index = tokens.findIndex((t) => equal(t, bearer) || equal(digest(t), cookies.demo_session));
        check(index >= 0, 401);
        return roles[index];
    };
    const requireRole = (role) => check(identity() === role, 403);
    if (req.method === "GET") {
        if (files.has(path)) {
            const [file, type] = files.get(path);
            res.setHeader("Content-Type", type + "; charset=utf-8");
            res.end(file);
            return;
        }
        if (path === "/build-info") return { buildSha: build };
        if (path === "/me") return { id: identity() };
        if (path === "/query") {
            requireRole("fixture-service");
            const row = store.find(one(q, "idempotencyKey"));
            check(row, 404);
            return { fixtureId: row.fixture_id, namespace: row.namespace, state: row.state };
        }
        if (path === "/employees") {
            requireRole("editor");
            const scope = Object.fromEntries(["code", "namespace"].filter((k) => q.has(k)).map((k) => [k, one(q, k)]));
            return store.employees(store.scope(scope));
        }
        throw new Problem(404);
    }
    check(req.method === "POST" || (req.method === "DELETE" && path === "/cleanup"), 405);
    const data = JSON.parse(body);
    check(object(data));
    if (path === "/login") {
        allowed(data, ["token"]);
        check("token" in data);
        check(
            tokens.some((t) => equal(data.token, t)),
            401,
        );
        res.setHeader(
            "Set-Cookie",
            "demo_session=" +
                digest(data.token) +
                "; Path=/; HttpOnly; SameSite=Strict" +
                (req.socket.encrypted ? "; Secure" : ""),
        );
        return { status: "AUTHENTICATED" };
    }
    if (path === "/prepare" || path === "/cleanup") {
        requireRole("fixture-service");
        return fixture(store, data, path === "/prepare");
    }
    if (path === "/employees") {
        requireRole("editor");
        allowed(data, ["name", "namespace", "code"]);
        check(text(data.name) && Array.from(data.name).length <= 160);
        await controls?.validate(data.name);
        return store.create(store.scope(data), data.name);
    }
    if (path === "/maintenance") {
        requireRole("maintenance");
        allowed(data, ["limit"]);
        return store.maintenance("limit" in data ? data.limit : 100);
    }
    if (controls && path.startsWith("/test/")) {
        requireRole("maintenance");
        return controls.handle(path, data, store);
    }
    throw new Problem(404);
}
function handler(context, mode) {
    return async (req, res) => {
        res.setHeader("X-Request-Id", randomUUID());
        res.setHeader("X-Build-Sha", context.build);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Type", "application/json");
        try {
            const url = new URL(req.url, "http://localhost");
            const cookies = Object.fromEntries((req.headers.cookie ?? "").split(/;\s*/).map((c) => c.split("=")));
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
                size += chunk.length;
                check(size <= (mode === "identity" ? 8192 : 1024 * 1024), 413);
                chunks.push(chunk);
            }
            const ctx = { req, res, url, cookies, body: Buffer.concat(chunks).toString() };
            if (mode === "identity") {
                await context.browserLogin.identity(ctx);
                return;
            }
            if (mode === "fixture")
                check(
                    ["/me", "/prepare", "/query", "/cleanup", "/maintenance", "/build-info"].includes(url.pathname),
                    404,
                );
            const browserLogin = mode === "business" ? context.browserLogin : null;
            if (browserLogin?.entry(ctx)) return;
            const result = await employee(ctx, context, browserLogin);
            if (!res.writableEnded) res.end(JSON.stringify(result));
        } catch (error) {
            const status = error instanceof Problem ? error.status : error instanceof SyntaxError ? 400 : 500;
            if (!res.headersSent) {
                res.statusCode = status;
                res.end(
                    JSON.stringify({
                        code:
                            { 409: "NAMESPACE_CLOSED_OR_CONFLICT", 403: "FORBIDDEN", 401: "UNAUTHORIZED" }[status] ??
                            "INVALID_REQUEST",
                    }),
                );
            } else res.destroy();
        }
    };
}
export async function start(env = process.env, controls, clock) {
    const tokens = ["BUSINESS", "FIXTURE", "MAINTENANCE"].map((role) => env["VERIQ_DEMO_" + role + "_TOKEN"]);
    check(tokens.every((t) => t?.length >= 24) && new Set(tokens).size === 3);
    const previous = process.umask(0o077);
    let store;
    try {
        store = new Store(env.VERIQ_DEMO_DATABASE);
    } finally {
        process.umask(previous);
    }
    const context = { store, tokens, build: env.VERIQ_DEMO_BUILD_SHA ?? "development", controls };
    check(/^[!-~]{1,256}$/u.test(context.build));
    const servers = [];
    async function bind(port, mode, host = "127.0.0.1", tls) {
        check(Number.isInteger(port) && port >= 0 && port <= 65535);
        const server = tls ? https(tls, handler(context, mode)) : createServer(handler(context, mode));
        servers.push(server);
        server.listen(port, host);
        await once(server, "listening");
    }
    function close() {
        for (const s of servers) {
            s.close();
            s.closeAllConnections();
        }
        store.db.close();
    }
    try {
        if (Object.keys(env).some((key) => key.startsWith("VERIQ_DEMO_BROWSER_LOGIN_"))) {
            check(!tokens.includes(env.VERIQ_DEMO_BROWSER_LOGIN_PASSWORD));
            const browserLogin = new BrowserLogin(env, clock);
            context.browserLogin = browserLogin;
            const tls = {
                cert: readFileSync(env.VERIQ_DEMO_BROWSER_LOGIN_CERT),
                key: readFileSync(env.VERIQ_DEMO_BROWSER_LOGIN_KEY),
            };
            await bind(browserLogin.appPort, "business", "127.0.0.1", tls);
            await bind(browserLogin.idpPort, "identity", "127.0.0.1", {
                cert: env.VERIQ_DEMO_BROWSER_LOGIN_IDP_CERT
                    ? readFileSync(env.VERIQ_DEMO_BROWSER_LOGIN_IDP_CERT)
                    : tls.cert,
                key: env.VERIQ_DEMO_BROWSER_LOGIN_IDP_KEY
                    ? readFileSync(env.VERIQ_DEMO_BROWSER_LOGIN_IDP_KEY)
                    : tls.key,
            });
            if (env.VERIQ_DEMO_BROWSER_LOGIN_FIXTURE_PORT)
                await bind(Number(env.VERIQ_DEMO_BROWSER_LOGIN_FIXTURE_PORT), "fixture");
        } else await bind(Number(env.VERIQ_DEMO_PORT ?? 8090), "ordinary", env.VERIQ_DEMO_BIND);
        return { port: servers[0].address().port, close };
    } catch (error) {
        close();
        throw error;
    }
}
if (import.meta.main) {
    const demo = await start();
    process.once("SIGTERM", demo.close);
    process.once("SIGINT", demo.close);
}
