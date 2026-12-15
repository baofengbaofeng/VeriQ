import assert from "node:assert/strict";
const [attempt, receipt, digest, state] = process.argv.slice(2);
const base = new URL(process.env.VERIQ_B);
assert.equal(base.hostname, "127.0.0.1");
const login = await fetch(new URL("/api/v1/login", base), {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD }),
});
assert.equal(login.status, 200);
const { token } = await login.json();
const read = (suffix) =>
    fetch(new URL("/api/v1/reports/" + attempt + suffix, base), {
        redirect: "error",
        headers: { authorization: "Bearer " + token },
    });
const report = await read("");
assert.equal(report.status, 200);
const data = await report.json();
assert.equal(data.receipt, receipt);
assert.equal(data.evidence, state);
assert.equal(data.outcome, "PASSED");
assert.ok(data.manifest.artifacts.includes(digest));
assert.equal((await read("/artifacts/" + digest)).status, 404);
if (state === "RETIRED") assert.deepEqual(data.artifacts, []);
