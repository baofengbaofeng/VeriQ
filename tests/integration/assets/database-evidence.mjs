// Run after the managed execution fixture on a dedicated MySQL test instance.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";

const url = new URL(process.env.VERIQ_DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
const schema = url.pathname.slice(1);
assert.match(schema, /^veriq_(retention_[0-9]+|ci|review_[0-9]+)_test$/);
const port = Number(url.port || 3306);
assert.ok(process.env.MYSQL_DEFAULTS);
const flags = [
    "--defaults-extra-file=" + process.env.MYSQL_DEFAULTS,
    "--protocol=TCP",
    "--host=127.0.0.1",
    "--port=" + port,
    "--database=" + schema,
    "-N",
    "-B",
];
const db = (sql) =>
    execFileSync("mysql", flags, { input: sql + ";\n", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const [workspaceId, environmentId, run, attemptId, job] =
    db(`SELECT w.public_id,e.public_id,r.public_id,a.public_id,j.public_id
 FROM veriq_jobs j JOIN veriq_workspaces w ON j.workspace_id=w.id \
JOIN veriq_attempts a ON a.job_id=j.id JOIN veriq_runs r ON r.id=j.run_id
 JOIN veriq_attempt_evidence_policies safe ON safe.workspace_id=j.workspace_id \
AND safe.attempt_id=a.id AND safe.is_sensitive=0
 JOIN veriq_execution_bindings b ON b.job_id=j.id JOIN veriq_resource_versions v ON v.id=b.environment_version
 JOIN veriq_authoring_resources e ON e.id=v.resource_id
 WHERE e.archived=0 AND e.deleted=0 AND v.deleted=0 AND b.deleted=0 AND a.deleted=0 AND j.deleted=0 \
ORDER BY a.id LIMIT 1`).split("\t");
for (const value of [workspaceId, environmentId, run, attemptId, job]) assert.match(value, /^[a-f0-9-]{36}$/);
const username = "vq_reader_" + randomUUID().slice(0, 8);
const database = "veriq_" + username + "_test";
// A service container sees the runner's bridge address, even on a loopback-published port.
// Grant only the host observed on this same TCP route, never a wildcard.
const client = db("SELECT IF(SUBSTRING_INDEX(USER(),'@',-1)='localhost','127.0.0.1',SUBSTRING_INDEX(USER(),'@',-1))");
assert.match(client, /^[a-zA-Z0-9.:-]{1,255}$/);
const user = "'" + username + "'@'" + client + "'";
const replacement = "Db!" + randomUUID();
const secret = "Db!" + randomUUID();
const privateValue = randomUUID();
const approved = { workspaceId, engine: "MYSQL", host: "127.0.0.1", port, database, username };
const api = "http://127.0.0.1:" + Number(process.env.TEST_DATABASE_EVIDENCE_PORT ?? 13562);
let child,
    created = false,
    granted = false;
try {
    db("CREATE DATABASE " + database + " COLLATE utf8mb4_0900_as_cs");
    created = true;
    db("CREATE USER " + user + " IDENTIFIED BY '" + secret + "'");
    granted = true;
    db(`CREATE TABLE ${database}.orders(run_id VARCHAR(50),tenant VARCHAR(30),state VARCHAR(20),token VARCHAR(80));
 INSERT INTO ${database}.orders VALUES ('${run}','ours','paid','${privateValue}'),\
('${run}','other','private-tenant','${privateValue}');
 GRANT SELECT ON ${database}.orders TO ${user}`);
    const env = { ...process.env, VERIQ_ORIGIN: api };
    delete env.VERIQ_ADMIN_PASSWORD;
    delete env.MYSQL_DEFAULTS;
    child = spawn(process.argv[2], ["--listen", new URL(api).host], { env, stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
        assert.equal(child.exitCode, null);
        if (
            await fetch(api + "/ready").then(
                (r) => r.ok,
                () => false,
            )
        )
            break;
        await sleep(100);
    }
    let token;
    const call = async (path, data, status = 200, method = data === undefined ? "GET" : "POST") => {
        const res = await fetch(api + "/api/v1/" + path, {
            method,
            headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
            body: JSON.stringify(data),
        });
        const text = await res.text();
        for (const value of [secret, replacement, privateValue, "private-tenant"]) assert.ok(!text.includes(value));
        assert.equal(res.status, status, path + " " + res.status + " " + (res.ok ? "" : text.slice(0, 125)));
        return JSON.parse(text);
    };
    token = (await call("login", { email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD })).token;
    const base = "workspaces/" + workspaceId + "/",
        path = base + "quality/evidence-connections";
    const { workspaceId: _, ...target } = approved;
    const object = {
        name: "orders",
        key: "run_id",
        fields: ["state", "token"],
        maskedFields: ["token"],
        tenantField: "tenant",
        tenantValue: "ours",
    };
    const rule = { name: "paid", object: "orders", field: "state", expected: "paid" };
    const settings = {
        ...target,
        environmentId,
        objects: [object],
        rules: [rule, { ...rule, name: "pending", expected: "pending" }],
        allowExploration: true,
    };
    const input = { kind: "DATABASE", name: "test " + randomUUID(), enabled: true, settings };
    // No installation-wide host registration is required for a workspace connection.
    await call(path, { ...input, secret, settings: { ...settings, rules: [{ ...rule, field: "token" }] } }, 400);
    const conn = await call(path, { ...input, secret }, 201);
    assert.equal(conn.credentialConfigured, true);
    assert.equal(conn.revision, 1);
    assert.ok(!("secret" in conn));
    const found = await call(path + "?kind=DATABASE&q=" + encodeURIComponent(username) + "&sort=enabled:desc");
    assert.equal(found.total, 0);
    const page = await call(path + "?kind=DATABASE&q=" + encodeURIComponent(input.name));
    assert.deepEqual(page.items, [conn]);
    const edit = path + "/" + conn.id;
    assert.deepEqual(await call(edit + "/check", {}), { status: "OK" });
    const root = base + "runs/" + run + "/database-evidence",
        check = root + "/verify-v2";
    const list = root + "?attemptId=" + attemptId + "&includeObservedAt=true&caseExecutionId=" + job;
    // Restoring the workspace policy must not expose earlier protected attempts.
    const [protectedRun, protectedAttempt] = db(`SELECT r.public_id,a.public_id FROM veriq_attempts a
        JOIN veriq_attempt_evidence_policies p ON p.workspace_id=a.workspace_id \
AND p.attempt_id=a.id AND p.is_sensitive=1
        JOIN veriq_jobs j ON j.id=a.job_id JOIN veriq_runs r ON r.id=j.run_id
        JOIN veriq_execution_bindings b ON b.job_id=j.id JOIN veriq_resource_versions v ON v.id=b.environment_version
        JOIN veriq_authoring_resources e ON e.id=v.resource_id
        WHERE e.public_id='${environmentId}' AND j.deleted=0 AND a.deleted=0 ORDER BY a.id LIMIT 1`).split("\t");
    assert.ok(protectedAttempt);
    const hidden = await call(base + "runs/" + protectedRun + "/database-evidence?attemptId=" + protectedAttempt);
    assert.deepEqual(hidden, { items: [], plans: [], page: 1, size: 25, total: 0, totalPages: 0 });
    const plans = await call(list);
    assert.equal(plans.plans[0].attemptId, attemptId);
    assert.deepEqual(plans.plans[0].rules, ["paid", "pending"]);
    assert.equal((await call(root + "?attemptId=" + randomUUID())).plans.length, 0);
    const request = {
        attemptId,
        object: "orders",
        connectionId: conn.id,
        connectionRevision: 1,
        requestId: randomUUID(),
    };
    await call(check, { ...request, sql: "unsupported" }, 422);
    await call(check, { ...request, object: "other" }, 403);
    await call(check, { ...request, attemptId: randomUUID() }, 404);
    const both = await Promise.all([
        call(check, request),
        call(check, { ...request, requestId: randomUUID(), rule: "paid" }),
    ]);
    assert.equal(both[0].outcome, "OBSERVATION");
    assert.deepEqual(both[0].rows, [{ state: "paid", token: "***" }]);
    assert.equal(both[1].outcome, "SUPPORTED");
    assert.deepEqual(both[1].rows, [{ state: "paid" }]);
    assert.deepEqual(await call(check, request), both[0]);
    assert.equal((await call(check, { ...request, rule: "pending" }, 409)).code, "DATABASE_REQUEST_CONFLICT");
    assert.equal((await call(check, { ...request, requestId: randomUUID(), rule: "pending" })).outcome, "INCONSISTENT");
    const sessions = () =>
        db("SELECT ID FROM information_schema.PROCESSLIST WHERE USER='" + username + "' ORDER BY ID");
    const pool = sessions();
    assert.match(pool, /^[0-9]+(\n[0-9]+)?$/);
    for (let i = 0; i < 3; i++) await call(edit + "/check", {});
    assert.equal(sessions(), pool);
    assert.equal((await call(list)).items.length, 3);
    assert.ok((await call(list)).items.every((x) => x.observedAt));
    assert.ok((await call(root)).items.every((x) => !("observedAt" in x)));
    const labeled = list + "&includeLabels=true";
    const filtered = await call(labeled + "&objects=orders&outcomes=SUPPORTED,INCONSISTENT");
    assert.deepEqual(filtered.objectOptions, ["orders"]);
    assert.deepEqual(filtered.items.map((item) => item.outcome).sort(), ["INCONSISTENT", "SUPPORTED"]);
    assert.ok([...filtered.items, ...filtered.plans].every((item) => item.connectionName === input.name));
    const ordered = labeled + "&objects=orders&outcomes=SUPPORTED,INCONSISTENT&size=1&sort=outcome:asc,createdAt:desc";
    const second = await call(ordered + "&page=2");
    assert.equal(second.page, 2);
    assert.equal(second.size, 1);
    assert.equal(second.total, 2);
    assert.equal(second.totalPages, 2);
    assert.deepEqual(
        second.items.map((row) => row.outcome),
        ["SUPPORTED"],
    );
    assert.deepEqual(second.objectOptions, filtered.objectOptions);
    assert.deepEqual(second.plans, filtered.plans);
    assert.deepEqual(
        (await call(ordered + "&page=1")).items.map((row) => row.outcome),
        ["INCONSISTENT"],
    );
    assert.deepEqual(await call(ordered + "&page=3"), { ...second, items: [], page: 3 });
    const empty = await call(labeled + "&objects=other&outcomes=SUPPORTED");
    assert.deepEqual(empty.items, []);
    assert.deepEqual(empty.plans, filtered.plans);
    assert.deepEqual(empty.objectOptions, filtered.objectOptions);
    for (const invalid of [
        "page=0",
        "page=2&page=1",
        "size=101",
        "sort=objects:asc",
        "sort=outcome:desc,outcome:asc",
        "objects=orders,orders",
        "objects=x.y",
        "outcomes=INVALID",
        "outcomes=OBSERVATION&outcomes=SUPPORTED",
    ])
        await call(labeled + "&" + invalid, undefined, 422);
    assert.equal((await call(list)).items.length, 3);
    if (process.env.VERIQ_TEST_WORKSPACE_UI === "1")
        await (
            await import("../../e2e/browser/journeys/rust-database-evidence.mjs")
        ).checkDatabaseEvidence(
            api,
            workspaceId,
            run,
            input.name,
            secret,
            (await call("workspaces/" + workspaceId)).name,
        );
    // Pause a real pooled query, revoke the API session, then release the table.
    const blocker = spawn("mysql", [...flags, "--unbuffered"], { stdio: ["pipe", "pipe", "ignore"] });
    const blocked = { ...request, requestId: randomUUID() };
    let pending;
    try {
        blocker.stdin.write("LOCK TABLES " + database + ".orders WRITE; SELECT 1;\n");
        await Promise.race([
            once(blocker.stdout, "data"),
            sleep(3500, null, { ref: false }).then(() => {
                throw Error("fixture lock deadline");
            }),
        ]);
        pending = call(check, blocked, 401);
        pending.catch(() => {});
        let waiting = false;
        for (let n = 0; n < 60; n++) {
            waiting =
                db(
                    "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER='" +
                        username +
                        "' AND COMMAND<>'Sleep'",
                ) === "1";
            if (waiting) break;
            await sleep(30);
        }
        assert.ok(waiting);
        await call("logout", {});
    } finally {
        blocker.stdin.end("UNLOCK TABLES;\n");
    }
    await pending;
    assert.equal(
        db(
            "SELECT COUNT(*) FROM veriq_database_observations WHERE request_key='" +
                blocked.requestId +
                "' AND result IS NULL",
        ),
        "1",
    );
    token = (await call("login", { email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD })).token;
    await call(check, blocked, 409);
    db(
        "UPDATE veriq_database_observations SET deadline=UTC_TIMESTAMP(6) WHERE request_key='" +
            blocked.requestId +
            "'",
    );
    assert.equal((await call(check, blocked)).outcome, "OBSERVATION");
    const changed = { ...input, settings: { ...settings, objects: [{ ...object, key: "missing_key" }] }, revision: 1 };
    assert.equal((await call(edit, changed, 200, "PUT")).revision, 2);
    await call(edit, changed, 409, "PUT");
    assert.deepEqual((await call(list)).items, []);
    await call(check, request, 409);
    const absent = await call(check, { ...request, connectionRevision: 2, requestId: randomUUID() });
    assert.equal(absent.outcome, "UNVERIFIABLE");
    assert.deepEqual(absent.rows, []);
    db("ALTER USER " + user + " IDENTIFIED BY '" + replacement + "'");
    await call(edit, { ...input, revision: 2, secret: replacement }, 200, "PUT");
    await call(edit + "/check", {});
    assert.ok(
        sessions()
            .split("\n")
            .some((s) => !pool.split("\n").includes(s)),
    );
    await call(edit, { ...input, revision: 3, enabled: false }, 200, "PUT");
    assert.deepEqual(await call(list), { items: [], plans: [], page: 1, size: 25, total: 0, totalPages: 0 });
    assert.equal((await call(edit + "/check", {}, 409)).code, "EVIDENCE_CONNECTION_DISABLED");
    assert.equal(
        db(
            "SELECT COUNT(*) FROM veriq_evidence_connections WHERE public_id='" +
                conn.id +
                "' AND LOCATE('" +
                replacement +
                "',sealed_secret)=0",
        ),
        "1",
    );
    console.log(
        "PASS approved MySQL evidence, pooled sessions, frozen correlation, tenant projection, " +
            "masked replay, session revocation, fenced recovery, credential rotation and revision withdrawal",
    );
} finally {
    if (child && child.exitCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
    }
    if (granted) db("DROP USER " + user);
    if (created) db("DROP DATABASE " + database);
}
