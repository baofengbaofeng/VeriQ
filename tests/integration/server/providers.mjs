import { inspectMaterials } from "./assistant-files.mjs";
import { reply } from "./assistant-approval.mjs";
import { answer, workspaceGeneration } from "./workspace-generation.mjs";
// Both APIs share only the MySQL ledger. A private CA and a randomized key keep this fixture local.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { certificate } from "../assets/loopback-cert.mjs";
import { isolatedApi } from "../distributed/isolated-api.mjs";

const login = async (origin) => {
    const res = await fetch(origin + "/api/v1/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD }),
    });
    assert.equal(res.status, 200);
    return res.json();
};
const session = await login(process.env.VERIQ_A);
const { workspaceId, name: workspaceName } = session.workspaces.find(
    (w) => w.role === "OWNER" && (!process.argv[2] || w.workspaceId === process.argv[2]),
);
const root = mkdtempSync(join(tmpdir(), "workspace-model-"));
const file = certificate(root);
const secrets = [randomUUID(), randomUUID()];
let calls = 0,
    wait,
    mode = "ok";
const sockets = new Set();
const provider = createServer({ key: file("site.key"), cert: file("site.pem") }, async (req, res) => {
    calls++;
    sockets.add(req.socket);
    const anthropic = req.url === "/v1/messages";
    assert.ok(anthropic || req.url === "/v1/chat/completions");
    assert.ok(
        anthropic
            ? req.headers["x-api-key"] === secrets[1] && req.headers["anthropic-version"] === "2023-06-01"
            : req.headers.authorization === "Bearer " + secrets[0],
    );
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, "local-model");
    assert.ok(!secrets.some((key) => raw.includes(key)));
    if (wait) {
        wait.seen.resolve();
        await wait.done.promise;
    }
    if (mode === "cut") {
        res.destroy();
        return;
    }
    if (mode === "redirect") {
        res.writeHead(307, { location: "/unexpected" });
        res.end();
        return;
    }
    const text = Array.isArray(body.messages[0].content)
        ? inspectMaterials(body.messages[0].content, anthropic)
        : body.messages[0].content.startsWith("Follow workspaceAgent definition")
          ? reply(body)
          : answer(body, secrets[0]);
    res.setHeader("content-type", "application/json");
    res.end(
        JSON.stringify(
            anthropic
                ? { content: [{ text }], usage: { input_tokens: 10, output_tokens: 8 } }
                : { choices: [{ message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 8 } },
        ),
    );
});
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
const baseURL = "https://127.0.0.1:" + provider.address().port + "/v1";
const targets = ["ANTHROPIC", "OPENAI_COMPATIBLE"].map((adapter) => ({
    workspaceId,
    baseURL,
    adapter,
    caPem: file("ca.pem"),
}));
process.env.VERIQ_AI_TARGETS = JSON.stringify(targets);
process.env.VERIQ_MYSQL_POOLS = JSON.stringify({ ai: 1, api: 4, runtime: 2, transfer: 1 });
let logged = false;
const checkLog = (line) => {
    if (secrets.some((key) => line.includes(key))) logged = true;
};
const pause = () => {
    wait = { seen: Promise.withResolvers(), done: Promise.withResolvers() };
};
const resume = () => {
    wait?.done.resolve();
    wait = undefined;
};
try {
    process.env.TEST_PORT_OUTAGE = process.env.TEST_PROVIDER_A ?? "13564";
    await isolatedApi(async ({ api: a }) => {
        process.env.TEST_PORT_OUTAGE = process.env.TEST_PROVIDER_B ?? "13565";
        await isolatedApi(async ({ api: b }) => {
            const url = "/api/v1/workspaces/" + workspaceId + "/ai/providers";
            const call = async (
                origin,
                tail = "",
                body,
                status = 200,
                method = body === undefined ? "GET" : "POST",
                token = session.token,
            ) => {
                const res = await fetch(origin + url + tail, {
                    method,
                    headers: { "content-type": "application/json", authorization: "Bearer " + token },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(15000),
                });
                const text = await res.text();
                assert.ok(!secrets.some((key) => text.includes(key)) && !text.includes('"apiKey"'));
                assert.equal(
                    res.status,
                    status,
                    method + " " + tail + " " + res.status + " " + (res.ok ? "" : text.slice(0, 100)),
                );
                return JSON.parse(text);
            };
            const config = {
                name: "Local provider",
                adapter: "OPENAI_COMPATIBLE",
                baseURL,
                model: "local-model",
                enabled: true,
                supportsImages: true,
                monthlyBudgetUsd: 1,
                inputUsdPerMillion: 1,
                outputUsdPerMillion: 2,
                maxOutputTokens: 2048,
                maxRequestUsd: 0.5,
            };
            const create = { ...config, apiKey: secrets[0] };
            await call(a, "", config, 422);
            const custom = await call(a, "", { ...create, baseURL: "https://model.example.org/custom" }, 201);
            assert.equal(custom.baseURL, "https://model.example.org/custom");
            await call(b, "/" + custom.id, undefined, 200, "DELETE");
            const denied = await call(a, "", { ...create, baseURL: "invalid URL" }, 422);
            assert.equal(denied.code, "AI_ENDPOINT_INVALID");
            assert.equal((await call(b, "?q=local-model")).total, 0);
            await call(b, "", { ...create, baseURL: baseURL + "?token=hidden" }, 422);
            const provider = await call(a, "", create, 201);
            assert.equal(provider.revision, 1);
            assert.equal(provider.keyConfigured, true);
            assert.equal(
                (await call(b, "?q=local-model&sort=enabled:asc&adapter=OPENAI_COMPATIBLE&enabled=true")).total,
                1,
            );
            const path = "/" + provider.id;
            const test = path + "/connection-tests";
            const key = { requestId: randomUUID() };
            pause();
            const pending = call(a, test, key);
            await Promise.race([wait.seen.promise, pending.then(() => assert.fail("did not call model"))]);
            // The sole AI connection on API A must be free during external IO.
            const balance = (await call(a, path)).budget;
            assert.ok(balance.heldUsd > 0 && balance.estimatedUsedUsd === 0);
            assert.equal((await call(b, test, key)).status, "RUNNING");
            await call(b, path, { ...config, monthlyBudgetUsd: 0 }, 409, "PUT");
            await call(a, path, { ...config, name: "changed" }, 409, "PUT");
            resume();
            const receipt = await pending;
            assert.equal(receipt.status, "SUCCEEDED");
            assert.equal(receipt.costUsd, 0.000026);
            assert.deepEqual(await call(b, test, key), receipt);
            assert.equal(calls, 1);
            const next = await call(a, test, { requestId: randomUUID() });
            assert.equal(next.status, "SUCCEEDED");
            assert.equal(calls, 2);
            assert.equal(sockets.size, 1);
            const budget = (await call(b, path)).budget;
            assert.equal(budget.heldUsd, 0);
            assert.equal(budget.estimatedUsedUsd, 0.000052);
            await call(b, path, { ...config, monthlyBudgetUsd: budget.estimatedUsedUsd }, 200, "PUT");
            await call(a, test, { requestId: randomUUID() }, 409);
            await call(a, path, config, 200, "PUT");
            if (process.env.VERIQ_TEST_WORKSPACE_UI === "1") {
                const { checkProviders } = await import("../../e2e/browser/journeys/rust-providers.mjs");
                await checkProviders(a, workspaceId, workspaceName, config.name, secrets[0]);
            }
            await workspaceGeneration({
                a,
                b,
                session,
                providerId: provider.id,
                workspaceId,
                pause,
                resume,
                seen: () => wait.seen.promise,
                calls: () => calls,
            });
            const { privateAssistant } = await import("./assistant.mjs");
            await privateAssistant({
                imageSupport: (enabled) => call(b, path, { ...config, supportsImages: enabled }, 200, "PUT"),
                a,
                b,
                session,
                workspaceId,
                providerId: provider.id,
                pause,
                resume,
                seen: () => wait.seen.promise,
                calls: () => calls,
            });
            const anthropic = { ...config, adapter: "ANTHROPIC" };
            await call(b, path, anthropic, 422, "PUT");
            await call(b, path, { ...anthropic, apiKey: secrets[1] }, 200, "PUT");
            assert.equal((await call(b, test, { requestId: randomUUID() })).status, "SUCCEEDED");
            pause();
            const token = (await login(a)).token;
            const revoked = call(a, test, { requestId: randomUUID() }, 401, "POST", token);
            await Promise.race([wait.seen.promise, revoked.then(() => assert.fail("call not started"))]);
            assert.equal(
                (
                    await fetch(b + "/api/v1/logout", {
                        method: "POST",
                        body: "{}",
                        headers: { "content-type": "application/json", authorization: "Bearer " + token },
                    })
                ).status,
                200,
            );
            resume();
            await revoked;
            const paid = (await call(a, path)).budget;
            assert.equal(paid.heldUsd, 0);
            for (mode of ["cut", "redirect"]) {
                const count = calls;
                const key = { requestId: randomUUID() };
                const failed = await call(a, test, key);
                assert.equal(failed.status, "FAILED");
                assert.equal(failed.costState, "UNKNOWN");
                assert.deepEqual(await call(b, test, key), failed);
                assert.equal(calls, count + 1);
            }
            const held = (await call(a, path)).budget;
            assert.ok(held.heldUsd > 0);
            assert.equal(held.estimatedUsedUsd, paid.estimatedUsedUsd);
            await call(a, path, { ...anthropic, enabled: false }, 200, "PUT");
            await call(b, test, { requestId: randomUUID() }, 409);
            await call(b, path, undefined, 200, "DELETE");
            await call(a, path, undefined, 404);
        }, checkLog);
    }, checkLog);
    assert.equal(logged, false);
    console.log(
        "PASS two model protocols, pooled HTTPS, single SQL slot, concurrent idempotency, budget holds, revocation, no redirect or retry and key rotation",
    );
} finally {
    resume();
    provider.closeAllConnections();
    provider.close();
    rmSync(root, { recursive: true, force: true });
}
