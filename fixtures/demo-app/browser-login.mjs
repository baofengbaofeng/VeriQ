import { token, check } from "./store.mjs";
import { scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

function site(origin) {
    const { hostname, port } = new URL(origin);
    check(
        (hostname === "127.0.0.1" || hostname === "localhost" || hostname.endsWith(".localhost")) &&
            port &&
            origin === "https://" + hostname + ":" + port,
    );
    return { hostname, port: Number(port) };
}
const stateKey = "__Host-veriq_login_state",
    sessionKey = "__Host-veriq_login_session";
const cookie = (k, v) => k + "=" + v + "; Path=/; Secure; HttpOnly; SameSite=Lax";
function exactly(params, name) {
    const values = params.getAll(name);
    check(values.length === 1);
    return values[0];
}
function redirect(res, target, status = 303) {
    res.writeHead(status, { Location: target });
    res.end();
    return true;
}
export class BrowserLogin {
    #salt = token();
    #hash;
    #attempts = new Map();
    #sessions = new Map();
    constructor(env, clock = () => performance.now()) {
        this.business = env.VERIQ_DEMO_BROWSER_LOGIN_APP_ORIGIN;
        this.idp = env.VERIQ_DEMO_BROWSER_LOGIN_IDP_ORIGIN;
        const a = site(this.business),
            b = site(this.idp);
        check(a.port !== b.port && a.hostname !== b.hostname);
        this.appPort = a.port;
        this.idpPort = b.port;
        this.user = env.VERIQ_DEMO_BROWSER_LOGIN_USERNAME;
        const password = env.VERIQ_DEMO_BROWSER_LOGIN_PASSWORD;
        check(this.user?.length >= 1 && this.user.length <= 120 && password?.length >= 24 && password.length <= 256);
        this.#hash = scryptSync(password, this.#salt, 32);
        this.clock = clock;
    }
    reserve(records) {
        for (const [id, item] of records) if (item.until <= this.clock()) records.delete(id);
        check(records.size < 1024, 503);
    }
    pending(state) {
        const item = this.#attempts.get(state);
        check(item?.until > this.clock() && !item.code, 403);
        return item;
    }
    active(cookies) {
        return this.#sessions.get(cookies[sessionKey])?.until > this.clock();
    }
    entry({ req, res, url, cookies }) {
        check("https://" + req.headers.host === this.business && req.socket.encrypted, 403);
        if (req.method !== "GET") return false;
        if (url.pathname === "/" && !this.active(cookies)) {
            this.reserve(this.#attempts);
            const state = token();
            this.#attempts.set(state, { until: this.clock() + 60000 });
            res.setHeader("Set-Cookie", cookie(stateKey, state));
            return redirect(res, this.idp + "/browser-login/sign-in?state=" + state, 302);
        }
        if (url.pathname !== "/browser-login/callback") return false;
        res.setHeader("Referrer-Policy", "no-referrer");
        const state = exactly(url.searchParams, "state"),
            code = exactly(url.searchParams, "code");
        const attempt = this.#attempts.get(state);
        check(state === cookies[stateKey] && attempt?.until > this.clock() && code && code === attempt.code, 403);
        this.reserve(this.#sessions);
        this.#attempts.delete(state);
        const session = token();
        this.#sessions.set(session, { until: this.clock() + 1800000 });
        res.setHeader("Set-Cookie", [cookie(stateKey, "") + "; Max-Age=0", cookie(sessionKey, session)]);
        return redirect(res, "/");
    }
    async identity({ req, res, url, body }) {
        check("https://" + req.headers.host === this.idp && req.socket.encrypted, 403);
        res.setHeader("Referrer-Policy", "same-origin");
        check(["/browser-login/sign-in", "/browser-login/login"].includes(url.pathname), 404);
        if (req.method === "GET" && url.pathname === "/browser-login/sign-in") {
            const state = exactly(url.searchParams, "state");
            this.pending(state);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(
                "<!doctype html><html lang='en'><title>Employee demo identity</title>" +
                    "<h1>Employee demo sign in</h1>" +
                    "<form method='post' action='/browser-login/login'>" +
                    "<input type='hidden' name='state' value='" +
                    state +
                    "'><label>Username <input name='username' " +
                    "autocomplete='username' required></label><label>Password " +
                    "<input name='password' type='password' autocomplete='current-password' required></label>" +
                    "<button type='submit'>Sign in</button></form></html>",
            );
            return;
        }
        check(req.method === "POST" && url.pathname === "/browser-login/login", 405);
        check(req.headers.origin === this.idp, 403);
        check(req.headers["content-type"]?.split(";")[0] === "application/x-www-form-urlencoded");
        const form = new URLSearchParams(body);
        check(form.size === 3);
        const [state, user, password] = ["state", "username", "password"].map((k) => exactly(form, k).trim());
        const record = this.pending(state);
        check(user === this.user && password.length >= 1 && password.length <= 256, 401);
        const key = await promisify(scrypt)(password, this.#salt, 32);
        check(timingSafeEqual(key, this.#hash), 401);
        // Password verification yields. Check the state again before issuing its single code.
        check(this.pending(state) === record, 403);
        record.code = token();
        redirect(res, this.business + "/browser-login/callback?" + new URLSearchParams({ state, code: record.code }));
    }
}
