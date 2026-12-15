import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
const origin = process.env.VERIQ_A;
assert(origin && new URL(origin).hostname === "127.0.0.1");
async function send(path, body, headers = {}, status = 200) {
    const result = await fetch(origin + "/api/v1/" + path, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
    });
    assert.equal(result.status, status, path);
    assert.match(result.headers.get("x-trace-id"), /^[0-9a-f]{32}$/);
    return result;
}
const credentials = { email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD };
await send("login", credentials, { origin: "https://other.invalid" }, 403);
const session = await send("login", credentials, { origin });
const data = await session.json();
assert.equal(data.token, undefined);
const cookies = session.headers.getSetCookie();
assert.match(cookies[0], /HttpOnly/);
const cookie = cookies.map((s) => s.split(";")[0]).join("; ");
const csrf = cookies
    .find((s) => s.startsWith("veriq_csrf="))
    .split(";")[0]
    .split("=")[1];
const web = { cookie, origin, "x-csrf-token": csrf };
const verifier = randomBytes(32).toString("hex");
const challenge = createHash("sha256").update(verifier).digest("base64url");
await send("desktop/authorize", { challenge }, { cookie, origin }, 403);
await send("desktop/authorize", { challenge }, { ...web, origin: "https://other.invalid" }, 403);
const { code } = await (await send("desktop/authorize", { challenge }, web)).json();
await send("desktop/exchange", { code, verifier: randomBytes(32).toString("hex") }, {}, 403);
const { token } = await (await send("desktop/exchange", { code, verifier })).json();
await send("desktop/exchange", { code, verifier }, {}, 403);
const desktop = { authorization: "Bearer " + token };
assert.equal((await (await send("me", undefined, desktop)).json()).accountId, data.accountId);
await send("logout", {}, web);
await send("me", undefined, { cookie }, 401);
await send("logout", {}, desktop);
await send("me", undefined, desktop, 401);
console.log("PASS browser CSRF, Origin, one-time desktop grant, independent revocation");
