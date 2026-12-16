// Refuse to drive a remote or unidentified installation with test accounts.
import assert from "node:assert/strict";

const port = Number(process.env.VERIQ_TEST_API_PORT ?? "8888");
assert(Number.isInteger(port) && port > 0 && port < 65536);
const response = await fetch(`http://127.0.0.1:${port}/ready`, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
});
assert.equal(response.status, 200, "Test API not ready");
