// Discard the first HTTP reply only after the upstream has committed. Retry
// from the CLI on a second process without exposing its employee token.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "./cli.mjs";

const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const origin of [a, b]) assert.equal(new URL(origin).hostname, "127.0.0.1");
async function api(path, token, body) {
    const response = await fetch(b + "/api/v1/" + path, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
        body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
}
const login = (credentials) => api("login", null, credentials);
const admin = (await login({ email: "admin@example.test", password })).token;
const { workspaceId } = await api("workspaces", admin, { name: "CLI " + randomUUID(), requestId: randomUUID() });
const root = "workspaces/" + workspaceId + "/";
const editor = { email: randomUUID() + "@example.test", password: randomUUID() };
const invitation = await api(root + "identity/invite", admin, { role: "EDITOR", email: editor.email });
await api("identity/accept-invite", null, { token: invitation.token, password: editor.password });
const { token } = await login(editor);
const tmp = await mkdtemp(join(tmpdir(), "veriq-cli-retry-"));
const source = join(tmp, "case.ts");
const submit = (server, ...args) => cli(server, workspaceId, token, "publish", "Review", source, ...args);
let receipt;
let requested;
let calls = 0;
const proxy = createServer(async (req, res) => {
    calls++;
    assert.equal(req.url, "/api/v1/" + root + "publications");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    requested = JSON.parse(body).requestId;
    const response = await fetch(a + req.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: req.headers.authorization },
        body,
    });
    assert.equal(response.status, 202);
    receipt = await response.json();
    res.destroy();
});
const verify = async (count) => {
    assert.equal((await api(root + "compilations", admin)).total, count);
    assert.equal((await api(root + "audit?q=compile.request-review&source=domain", admin)).total, count);
};
try {
    const code = "export default async function test({page}) { await page.setContent('<p>ok</p>'); }";
    await writeFile(source, code);
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    await assert.rejects(submit("http://127.0.0.1:" + proxy.address().port), (error) => {
        assert.equal(error.stdout, "");
        assert.equal(error.stderr.includes(token), false);
        assert.ok(requested && error.stderr.includes("--request-id " + requested), "missing CLI retry key");
        return true;
    });
    assert.equal(calls, 1);
    const replay = () => submit(b, "--request-id", requested);
    assert.deepEqual(await replay(), receipt);
    await verify(1);
    await writeFile(source, code + "\n// changed input");
    await assert.rejects(replay());
    await verify(1);
    await writeFile(source, code);
    assert.notEqual((await submit(b, "--request-id", randomUUID())).compilationId, receipt.compilationId);
    await verify(2);
    console.log("PASS dropped publish acknowledgement, cross-node CLI replay, conflict and fresh intent");
} finally {
    proxy.close();
    await rm(tmp, { recursive: true, force: true });
}
