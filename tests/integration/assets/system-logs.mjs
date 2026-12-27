// Run on a disposable POSIX loopback database initialized for admin@example.test.
// The fixture adds synthetic rows. Use a separate database from active worker or device tests.
// Set VERIQ_TEST_DATABASE_URL and VERIQ_DATABASE_URL to the same test URL. Supply
// MYSQL_DEFAULTS, VERIQ_ADMIN_PASSWORD, VERIQ_ASSET_KEY and
// VERIQ_STORE. Run node tests/integration/assets/system-logs.mjs target/debug/veriq-server.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

assert.equal(process.env.VERIQ_TEST_DATABASE_URL, process.env.VERIQ_DATABASE_URL);
const database = new URL(process.env.VERIQ_DATABASE_URL);
assert.equal(database.protocol, "mysql:");
const schema = database.pathname.slice(1);
assert.equal(database.hostname, "127.0.0.1");
assert.match(schema, /^veriq_(system_logs|review_[0-9]+)_test$/);
assert.ok(process.argv[2] && process.env.MYSQL_DEFAULTS && process.env.VERIQ_ADMIN_PASSWORD);
assert.ok(process.env.VERIQ_STORE && process.env.VERIQ_ASSET_KEY);
const flags = [
    "--defaults-extra-file=" + process.env.MYSQL_DEFAULTS,
    "--protocol=TCP",
    "--host=127.0.0.1",
    "--port=" + (database.port || "3306"),
    "--database=" + schema,
    "-N",
    "-B",
    "--raw",
];
const sql = (statement) =>
    execFileSync("mysql", flags, {
        input: statement + ";\n",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
    }).trim();
const email = "admin@example.test";
const workspaceId = sql(`SELECT w.public_id FROM veriq_workspaces w
    JOIN veriq_memberships m ON m.workspace_id=w.id JOIN veriq_accounts a ON a.id=m.account_id
    WHERE a.email='${email}' AND m.role='OWNER' AND m.deleted=0 AND w.deleted=0 ORDER BY w.id LIMIT 1`);
const uuid = /^[0-9a-f-]{36}$/;
assert.match(workspaceId, uuid);
const base = "workspaces/" + workspaceId;
const port = Number(process.env.TEST_SYSTEM_LOGS_PORT ?? 13565);
const [a, b] = [port, port + 1].map((n) => "http://127.0.0.1:" + n);
// The LOCAL collector requires a canonical path and rejects even a symlinked temporary root.
const directory = realpathSync(mkdtempSync(join(tmpdir(), "veriq-system-logs-")));
const file = join(directory, "source.jsonl");
const settings = { paths: [file] };
const secret = randomUUID();
const unrelated = randomUUID();
const children = [];

async function start(origin) {
    const env = {
        ...process.env,
        VERIQ_ORIGIN: origin,
        VERIQ_EVIDENCE_TARGETS: JSON.stringify([{ workspaceId, kind: "LOCAL", settings }]),
    };
    delete env.VERIQ_ADMIN_PASSWORD;
    delete env.MYSQL_DEFAULTS;
    delete env.MYSQL_PWD;
    const child = spawn(process.argv[2], ["--listen", new URL(origin).host], { env, stdio: "ignore" });
    children.push(child);
    for (let i = 0; i < 100; i++) {
        assert.equal(child.exitCode, null);
        if (
            await fetch(origin + "/ready").then(
                (res) => res.ok,
                () => false,
            )
        )
            return;
        await sleep(100);
    }
    throw new Error("Test API did not become ready");
}

function checkPrivate(text) {
    for (const marker of [secret, unrelated]) assert.ok(!text.includes(marker), "Out-of-scope or private log content");
}
async function call(origin, path, token, body, status = 200, method = body ? "POST" : "GET") {
    const response = await fetch(origin + "/api/v1/" + path, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000),
    });
    const text = await response.text();
    checkPrivate(text);
    assert.equal(response.status, status, method + " " + path + " returned " + response.status);
    return JSON.parse(text);
}

// Reproduce a released attempt's frozen source and privacy policy without a device service.
// All fixture rows are new. No existing runtime, job, lease, source or policy is updated.
function released(connection, sensitive) {
    assert.match(connection.id, uuid);
    assert.equal(connection.revision, 1);
    const run = randomUUID();
    const attemptId = randomUUID();
    sql(`START TRANSACTION;
        SET @w=(SELECT id FROM veriq_workspaces WHERE public_id='${workspaceId}'),
            @u=(SELECT id FROM veriq_accounts WHERE email='${email}');
        INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine)
          VALUES(@w,UUID(),UUID(),UNHEX(SHA2(UUID(),256)),'test');
        SET @runtime=LAST_INSERT_ID();
        INSERT INTO veriq_compilations(public_id,workspace_id,title,source,dependencies,timeout_ms,
          state,engine,created_by)
          VALUES(UUID(),@w,'logs','source',JSON_ARRAY(),30000,'PUBLISHED','test',@u);
        INSERT INTO veriq_publications(public_id,workspace_id,compilation_id,revision,title,script,digest,inventory,
          frozen,timeout_ms,engine,created_by)
          VALUES(UUID(),@w,LAST_INSERT_ID(),1,'logs','script',UNHEX(SHA2('script',256)),JSON_OBJECT(),JSON_OBJECT(),
            30000,'test',@u);
        SET @pub=LAST_INSERT_ID();
        INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,publication_id,created_by)
          VALUES(@w,'${run}',UUID(),UNHEX(SHA2(UUID(),256)),@pub,@u);
        INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,state,fence,created_by)
          VALUES(@w,UUID(),LAST_INSERT_ID(),@pub,0,JSON_OBJECT(),'CLOSED',1,@u);
        INSERT INTO veriq_attempts(workspace_id,public_id,runtime_id,job_id,epoch,fence,lease_hash,nonce,expires_at,
          phase,capacity,evidence,outcome,created_at,closed_at)
          VALUES(@w,'${attemptId}',@runtime,LAST_INSERT_ID(),1,1,UNHEX(SHA2(UUID(),256)),UUID(),UTC_TIMESTAMP(),
            'CLOSED','RELEASED','ACKNOWLEDGED','FAILED',UTC_TIMESTAMP(6)-INTERVAL 3 SECOND,UTC_TIMESTAMP(6));
        SET @attempt=LAST_INSERT_ID();
        INSERT INTO veriq_attempt_evidence_policies(workspace_id,attempt_id,is_sensitive)
          VALUES(@w,@attempt,${sensitive ? 1 : 0});
        INSERT INTO veriq_attempt_sources(workspace_id,attempt_id,connection_id,connection_revision,state)
          SELECT @w,@attempt,id,revision,'WAITING' FROM veriq_evidence_connections
            WHERE workspace_id=@w AND public_id='${connection.id}' AND enabled=1 AND revision=1;
        COMMIT`);
    const path = base + "/runs/" + run + "/system-logs";
    function state() {
        const rows = sql(`SELECT s.state,s.lease_key IS NULL,s.evidence,
            (SELECT COUNT(*) FROM veriq_audit_events WHERE target='${run}' AND operation='evidence.logs.collect')
            FROM veriq_attempt_sources s JOIN veriq_attempts a ON a.id=s.attempt_id WHERE a.public_id='${attemptId}'`);
        checkPrivate(rows);
        assert.equal(rows.split("\n").length, 1);
        const [state, free, records, receipts] = rows.split("\t");
        assert.equal(free, "1");
        return { state, evidence: records === "NULL" ? null : JSON.parse(records), receipts: Number(receipts) };
    }
    return { run, attemptId, path, collect: path + "/collect", state };
}

try {
    await start(a);
    await start(b);
    const admin = await call(a, "login", null, { email, password: process.env.VERIQ_ADMIN_PASSWORD });
    const token = admin.token;
    const connections = base + "/quality/evidence-connections";
    const input = { kind: "LOCAL", name: "logs " + randomUUID(), enabled: true, settings };
    await call(b, connections, token, { ...input, settings: { paths: [file + ".unapproved"] } }, 403);
    const conn = await call(a, connections, token, input, 201);
    const ordinary = released(conn, false);
    const sensitive = released(conn, true);
    const event = { workspaceId, attemptId: ordinary.attemptId, level: "INFO", service: "checkout" };
    function write(message) {
        const rows = [
            { ...event, timestamp: "2026-01-01T01:00:00+01:00", message, headers: { authorization: secret } },
            { ...event, timestamp: "2026-01-01T00:00:01Z", level: "WARN", message: "token=" + secret },
            { ...event, attemptId: sensitive.attemptId, message: secret, service: secret, status: 502, level: "ERROR" },
            { ...event, attemptId: randomUUID(), message: unrelated },
            { ...event, workspaceId: randomUUID(), message: unrelated },
        ];
        writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
    }
    write("accepted");
    const check = connections + "/" + conn.id + "/check";
    assert.deepEqual(await call(b, check, token, {}), { status: "OK" });
    const viewer = { email: randomUUID() + "@example.test", password: randomUUID() };
    const grant = await call(a, base + "/identity/invite", token, { email: viewer.email, role: "VIEWER" });
    await call(b, "identity/accept-invite", null, { token: grant.token, password: viewer.password });
    const guest = await call(b, "login", null, viewer);
    const before = ordinary.state();
    assert.deepEqual(before, { state: "WAITING", evidence: null, receipts: 0 });
    await call(a, ordinary.collect, null, {}, 401);
    await call(b, ordinary.collect, guest.token, {}, 403);
    await call(a, ordinary.collect, token, { path: file }, 422);
    await call(b, base + "/runs/" + randomUUID() + "/system-logs/collect", token, {}, 404);
    const other = await call(b, "workspaces", token, { name: "Logs " + randomUUID(), requestId: randomUUID() });
    const foreign = ordinary.path.replace(workspaceId, other.workspaceId);
    await call(a, foreign + "/collect", token, {}, 404);
    assert.deepEqual(ordinary.state(), before);

    const ok = { matched: 2, saved: 2, failedSources: 0 };
    for (const [index, origin] of [a, b].entries()) {
        assert.deepEqual(await call(origin, ordinary.collect, token, {}), ok);
        const current = ordinary.state();
        assert.equal(current.state, "READY");
        assert.equal(current.receipts, index + 1);
        assert.equal(current.evidence.records.length, 2);
        assert.equal(current.evidence.records[0].headers, "[WITHHELD]");
        const list = await call(origin === a ? b : a, ordinary.path + "?sort=eventAt:asc", token);
        assert.equal(list.total, 2);
        assert.deepEqual(
            list.items.map((r) => r.message),
            ["accepted", "[WITHHELD]"],
        );
        assert.ok(list.items[0].eventAt.startsWith("2026-01-01T00:00:00"));
        assert.deepEqual(list.availableLevels, ["INFO", "WARN"]);
    }
    const filtered = await call(a, ordinary.path + "?page=1&size=1&levels=WARN&q=checkout", token);
    assert.equal(filtered.total, 1);
    assert.equal(filtered.items[0].message, "[WITHHELD]");
    const redacted = await call(b, ordinary.path, guest.token);
    assert.equal(redacted.total, 0);
    assert.equal(redacted.sourceConfigured, false);
    const previous = ordinary.state();
    await call(a, ordinary.collect, guest.token, {}, 403);
    await call(b, foreign, token, undefined, 404);
    assert.deepEqual(ordinary.state(), previous);
    unlinkSync(file);
    assert.equal((await call(a, check, token, {}, 502)).code, "EVIDENCE_LOG_NOT_FOUND");
    assert.deepEqual(await call(b, ordinary.collect, token, {}), { matched: 0, saved: 0, failedSources: 1 });
    const failed = ordinary.state();
    assert.equal(failed.state, "FAILED");
    assert.deepEqual(failed.evidence, previous.evidence);
    assert.equal(failed.receipts, previous.receipts + 1);
    write("restored");
    assert.deepEqual(await call(b, check, token, {}), { status: "OK" });
    assert.deepEqual(await call(a, ordinary.collect, token, {}), ok);
    const recovered = ordinary.state();
    assert.equal(recovered.state, "READY");
    assert.equal(recovered.receipts, failed.receipts + 1);
    const restored = await call(b, ordinary.path + "?q=restored", token);
    assert.equal(restored.total, 1);

    assert.deepEqual(await call(b, sensitive.collect, token, {}), { matched: 1, saved: 1, failedSources: 0 });
    assert.deepEqual(sensitive.state().evidence.records, [{ level: "ERROR", status: 502 }]);
    const restricted = await call(a, sensitive.path, token);
    assert.equal(restricted.total, 1);
    assert.equal(restricted.items[0].message, "");
    assert.equal(restricted.items[0].service, "");
    await call(b, connections + "/" + conn.id, token, { ...input, enabled: false, revision: 1 }, 200, "PUT");
    assert.deepEqual(await call(a, ordinary.collect, token, {}), { matched: 0, saved: 0, failedSources: 0 });
    assert.equal((await call(b, ordinary.path, token)).total, 0);
    assert.equal((await call(a, sensitive.path, token)).total, 0);
    console.log("PASS released log collection, retries, recovery, visibility, audit, masking and revision withdrawal");
} finally {
    for (const child of children) {
        if (child.exitCode !== null) continue;
        const exited = once(child, "exit");
        child.kill();
        await exited;
    }
    rmSync(directory, { recursive: true, force: true });
}
