import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const { VERIQ_A: stopped, VERIQ_B: survivor, VERIQ_REPORT_PROBE: file, VERIQ_ADMIN_PASSWORD: password } = process.env;
const { attemptId, digest, receipt } = JSON.parse(await readFile(file, "utf8"));
assert.match(attemptId, /^[0-9a-f-]{36}$/);
assert.match(digest, /^[0-9a-f]{64}$/);
assert.ok(receipt);
for (const base of [stopped, survivor]) assert.equal(new URL(base).hostname, "127.0.0.1");
await assert.rejects(
    fetch(stopped + "/ready", { redirect: "error", signal: AbortSignal.timeout(3000) }),
    (error) => error.cause?.code === "ECONNREFUSED",
);
const api = survivor + "/api/v1/";
const session = await fetch(api + "login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.test", password }),
    redirect: "error",
});
assert.equal(session.status, 200);
const { token } = await session.json();
const options = { headers: { authorization: "Bearer " + token }, redirect: "error" };
const path = api + "reports/" + attemptId;
const report = await (await fetch(path, options)).json();
assert.equal(report.receipt, receipt);
assert.equal(report.outcome, "FAILED");
assert.equal(report.evidence, "ACKNOWLEDGED");
assert.ok(report.manifest.artifacts.includes(digest));
const trace = await fetch(path + "/artifacts/" + digest, options);
assert.equal(trace.status, 200);
assert.equal(
    createHash("sha256")
        .update(Buffer.from(await trace.arrayBuffer()))
        .digest("hex"),
    digest,
);
console.log(
    "PASS API process killed, acknowledged report, receipt and original browser trace recovered on surviving API",
);
