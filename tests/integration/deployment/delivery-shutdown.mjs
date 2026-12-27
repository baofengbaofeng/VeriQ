// Use a disposable writer with no concurrent Workers. Exercise actual HTTP delivery, SIGTERM and audit reads.
import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { isolatedApi } from "../distributed/isolated-api.mjs";
import { mysql, startWorker } from "./worker-fixture.mjs";

async function probe(request, token, [milliseconds, status, expected, outcome]) {
    const workspaceId = randomUUID();
    mysql(`INSERT INTO veriq_workspaces(public_id,name) VALUES('${workspaceId}','Shutdown probe');
        SET @w = LAST_INSERT_ID();
        INSERT INTO veriq_audit_events(workspace_id,public_id,actor,operation,request_key,target)
            VALUES(@w,UUID(),'private','run.completed','private','private');
        INSERT INTO veriq_outbox(workspace_id,event_id,topic,state,next_at)
            VALUES(@w,LAST_INSERT_ID(),'workspace','SENT',UTC_TIMESTAMP(6));`);
    let count = 0;
    const receiver = createServer((req, res) => {
        count++;
        req.resume();
        req.on("end", () => {
            if (!status) req.socket.destroy();
            else setTimeout(() => res.writeHead(status).end(), milliseconds);
        });
    }).listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const target = {
        channel: "WEBHOOK",
        workspaceId,
        since: "2020-01-01T00:00:00Z",
        url: "http://127.0.0.1:" + receiver.address().port,
        secret: randomBytes(32).toString("hex"),
    };
    const { worker, exited } = startWorker({ VERIQ_DELIVERY_TARGETS: JSON.stringify([target]) });
    try {
        await once(receiver, "request", { signal: AbortSignal.timeout(12000) });
        assert(worker.kill("SIGTERM"));
        assert.deepEqual(await exited, [0, null]);
        const result = mysql(`SELECT d.state,d.attempts FROM veriq_deliveries d
            JOIN veriq_workspaces w ON w.id=d.workspace_id WHERE w.public_id='${workspaceId}';`);
        assert.equal(result, expected + "\t1");
        assert.equal(count, 1);
        const audit = await request("/api/v1/admin/audit?source=domain&q=delivery.&workspaceId=" + workspaceId, {
            authorization: "Bearer " + token,
        });
        assert.equal(audit.status, 200);
        const { items, total } = await audit.json();
        assert.equal(total, 2);
        for (const [state, label] of [
            ["SENDING", "pending"],
            [expected, outcome],
        ]) {
            const row = items.find((item) => item.action === "delivery." + state);
            assert.equal(row.outcome, label);
            assert.equal(row.targetId, null);
        }
        console.log("PASS SIGTERM", milliseconds, "ms", status ?? "disconnect", "one delivery", expected, outcome);
    } finally {
        if (worker.exitCode === null) worker.kill("SIGTERM");
        await exited;
        receiver.closeAllConnections();
        receiver.close();
    }
}

await isolatedApi(async ({ request }) => {
    const login = await request(
        "/api/v1/login",
        { "content-type": "application/json" },
        JSON.stringify({ email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD }),
    );
    assert.equal(login.status, 200);
    const { token } = await login.json();
    for (const sample of [
        [0, 403, "DEAD", "failure"],
        [0, 503, "RETRY", "pending"],
        [0, null, "UNKNOWN", "unknown"],
        // Webhooks have their own 15-second deadline, independent of the 50-second drain.
        [14000, 200, "SENT", "success"],
        [16500, 200, "UNKNOWN", "unknown"],
    ])
        await probe(request, token, sample);
});
