// A normal server shutdown finishes established streams before closing the process.
import assert from "node:assert/strict";
import { isolatedApi } from "./isolated-api.mjs";

for (const signal of ["SIGTERM", "SIGINT"]) {
    await isolatedApi(async ({ request, terminate }) => {
        const headers = { "content-type": "application/json" };
        const credentials = { email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD };
        const login = await request("/api/v1/login", headers, JSON.stringify(credentials));
        assert.equal(login.status, 200);
        const { token, workspaces } = await login.json();
        headers.authorization = "Bearer " + token;
        const inbox = await request("/api/v1/notifications/stream", headers, "{}");
        const events = await request("/api/v1/events?workspaceId=" + workspaces[0].workspaceId, headers);
        for (const stream of [events, inbox]) {
            assert.equal(stream.status, 200);
            assert.match(stream.headers.get("content-type"), /^text\/event-stream/);
        }
        const [body] = await Promise.all([inbox.text(), events.text(), terminate(signal)]);
        assert.match(body, /event: *inbox/);
    });
}
