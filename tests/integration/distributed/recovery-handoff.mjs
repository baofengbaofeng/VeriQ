// Run only after startup.sh releases its worker. Hold the relay before its greeting so no secret
// reaches the socket, then terminate only the child created by this test and inspect durable state.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { publishSetting } from "../server/runtime-settings.mjs";
import { isolatedApi } from "./isolated-api.mjs";

const db = new URL(process.env.VERIQ_DATABASE_URL);
assert.equal(db.hostname, "127.0.0.1");
assert.equal(db.pathname, "/veriq_boot_test");
assert.ok(process.env.VERIQ_CI_MYSQL_DEFAULTS);
function sql(statement) {
    const args = [
        "--defaults-extra-file=" + process.env.VERIQ_CI_MYSQL_DEFAULTS,
        "--protocol=TCP",
        "--host=127.0.0.1",
        "--port=" + db.port,
        "--database=veriq_boot_test",
        "--batch",
        "--skip-column-names",
    ];
    return execFileSync("mysql", args, { input: statement, encoding: "utf8", timeout: 5000 }).trim();
}
async function until(probe, message) {
    const end = Date.now() + 9000;
    while (Date.now() < end) {
        if (probe()) return;
        await sleep(100);
    }
    assert.fail(message);
}

await isolatedApi(async ({ api, request }) => {
    const sockets = [];
    const relay = createServer((socket) => {
        sockets.push(socket);
        socket.on("error", () => socket.destroy());
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const email = "admin@example.test";
    const account = "account_id=(SELECT id FROM veriq_accounts WHERE email='admin@example.test')";
    const state = () => sql("SELECT mail_state FROM veriq_account_security WHERE " + account);
    const reset = async () => {
        const result = await request(
            "/api/v1/auth/password-reset",
            { "content-type": "application/json" },
            JSON.stringify({ email }),
        );
        assert.equal(result.status, 200);
        assert.deepEqual(await result.json(), {});
    };
    const env = { ...process.env, VERIQ_ORIGIN: api };
    delete env.VERIQ_ADMIN_PASSWORD;
    const start = () => spawn(resolve(env.CARGO_TARGET_DIR ?? "target", "debug", "veriq-worker"), [], { env });
    let worker;
    let disable;
    try {
        disable = await publishSetting(api, "SMTP", {
            host: "127.0.0.1",
            port: relay.address().port,
            from: "support@example.test",
        });
        await reset();
        worker = start();
        await until(() => sockets.length === 1, "worker never contacted the relay");
        assert.equal(state(), "SENDING");
        const key = randomUUID();
        // Inject a committed local event only after the outbound operation is blocked. A second worker
        // would hide a serialized consumer, so this installation has exactly one worker until the crash.
        const event = sql(`START TRANSACTION;
            SET @w=(SELECT MIN(id) FROM veriq_workspaces WHERE deleted=0);
            INSERT INTO veriq_audit_events(public_id,workspace_id,actor,operation,target,request_key)
            VALUES(UUID(),@w,'fixture','complete','test','${key}');
            SET @e=LAST_INSERT_ID();
            INSERT INTO veriq_outbox(workspace_id,event_id,topic,state,next_at)
            VALUES(@w,@e,'workspace','PENDING',UTC_TIMESTAMP(6));
            COMMIT;
            SELECT @e;`);
        assert.match(event, /^\d+$/);
        await until(
            () => sql(`SELECT COUNT(*) FROM veriq_outbox o JOIN veriq_inbox i ON i.event_id=o.event_id
                JOIN veriq_inbox_stream_items s ON s.inbox_id=i.id
                WHERE o.event_id=${event} AND o.state='SENT' AND i.${account}`) === "1",
            "local delivery waited for SMTP",
        );
        assert.equal(state(), "SENDING");
        const crashed = once(worker, "exit");
        assert.ok(worker.kill("SIGKILL"));
        assert.deepEqual(await crashed, [null, "SIGKILL"]);
        // Advance only the fixture's claim clock. Recovery must wait for an explicit new request.
        sql("UPDATE veriq_account_security SET mail_deadline=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE " + account);
        worker = start();
        await until(() => state() === "UNKNOWN", "expired claim not reconciled on restart");
        assert.equal(sockets.length, 1);
        await reset();
        assert.equal(state(), "UNKNOWN");
        sql("UPDATE veriq_account_security SET mail_requested_at=UTC_TIMESTAMP(6)-INTERVAL 2 MINUTE WHERE " + account);
        await reset();
        await until(() => sockets.length === 2, "explicit request did not grant a new attempt");
        assert.equal(state(), "SENDING");
        assert.equal(sql("SELECT mail_generation FROM veriq_account_security WHERE " + account), "2");
        console.log("PASS single-worker inbox progress, crash recovery, cooldown and explicit reissue");
    } finally {
        for (const socket of sockets) socket.destroy();
        relay.close();
        if (worker && worker.exitCode === null && worker.signalCode === null) {
            const ended = once(worker, "exit");
            worker.kill("SIGTERM");
            await ended;
        }
        if (disable) await disable();
    }
});
