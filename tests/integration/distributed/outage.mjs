// F17 and F19. Interrupt only the dedicated child API's TCP connections.
import assert from "node:assert/strict";
import { isolatedApi } from "./isolated-api.mjs";
const env = process.env;
await isolatedApi(async ({ request, bucket, mysql }) => {
    const credentials = JSON.stringify({ email: "admin@example.test", password: env.VERIQ_ADMIN_PASSWORD });
    const login = await request("/api/v1/login", { "content-type": "application/json" }, credentials);
    assert.equal(login.status, 200);
    const session = await login.json();
    const headers = { authorization: "Bearer " + session.token, "content-type": "application/json" };
    const devices = "/api/v1/workspaces/" + session.workspaces[0].workspaceId + "/devices";
    const count = async () => {
        const response = await request(devices, headers);
        assert.equal(response.status, 200);
        const { total } = await response.json();
        assert.ok(Number.isSafeInteger(total));
        return total;
    };
    const before = await count();
    mysql.disconnect();
    assert.equal((await request("/live")).status, 200);
    assert.equal((await request("/ready")).status, 503);
    assert.equal((await request(devices, headers, JSON.stringify({ name: "unavailable", quota: 1 }))).status, 503);
    mysql.restore();
    assert.equal((await request("/ready")).status, 200);
    assert.equal(await count(), before);
    console.log("PASS MySQL connection outage denied registration, readiness failed and recovered, no spurious device");
    if (bucket) {
        bucket.disconnect();
        assert.equal((await request("/live")).status, 200);
        assert.equal((await request("/ready")).status, 503);
        bucket.restore();
        assert.equal((await request("/ready")).status, 200);

        console.log("PASS S3 outage and recovery reflected by readiness, liveness preserved");
    }
    assert.equal((await request("/api/v1/logout", headers, "{}")).status, 200);
});
