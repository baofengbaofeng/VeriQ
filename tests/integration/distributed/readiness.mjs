/**
 * The drift fixture has a migrated SMTP profile. Disable it before boot.
 * Switch both live processes to it at once. Only the process with the original
 * installation key should be eligible for new business requests.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const url = new URL(process.env.VERIQ_DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.match(url.pathname, /^\/veriq_drift_[a-z0-9_]+_test$/);
assert.ok(process.env.MYSQL_DEFAULTS);
assert.ok(process.env.VERIQ_ASSET_KEY);
const db = (sql) =>
    execFileSync(
        "mysql",
        [
            "--defaults-extra-file=" + process.env.MYSQL_DEFAULTS,
            "--protocol=TCP",
            "--host=127.0.0.1",
            "--port=" + url.port,
            "--database=" + url.pathname.slice(1),
            "-BN",
        ],
        { input: sql, encoding: "utf8" },
    ).trim();

const children = [];
async function boot(key) {
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const addr = "127.0.0.1:" + socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
    const env = { ...process.env, VERIQ_ASSET_KEY: key, VERIQ_ORIGIN: "http://" + addr };
    delete env.VERIQ_ADMIN_PASSWORD;
    env.VERIQ_SMTP = "invalid";
    // A valid value under the retired key must never enable OAuth, even after a reload.
    env.VERIQ_EMPLOYEE_OAUTH = JSON.stringify({
        issuer: env.VERIQ_ORIGIN,
        audience: "veriq-api",
        clientId: "retired",
        scope: "veriq",
        jwksUrl: env.VERIQ_ORIGIN + "/jwks",
        introspectionUrl: env.VERIQ_ORIGIN + "/live",
        introspectionClientId: "local",
        introspectionSecret: randomBytes(32).toString("hex"),
        subjects: { employee: "00000000-0000-4000-8000-000000000001" },
    });
    env.VERIQ_OAUTH = env.VERIQ_EMPLOYEE_OAUTH;
    const child = spawn(join(env.CARGO_TARGET_DIR ?? "target", "debug", "veriq-server"), ["--listen", addr], {
        env,
        stdio: "ignore",
    });
    children.push(child);
    const status = async (path) => {
        const res = await fetch(env.VERIQ_ORIGIN + path, { signal: AbortSignal.timeout(5000) });
        await res.arrayBuffer();
        return res.status;
    };
    for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
        if ((await status("/live").catch(() => 0)) === 200) return status;
        await delay(100);
    }
    throw Error("The disposable API failed to start");
}

// Restrict the synthetic publication to the blank drift schema. No worker
// runs in this fixture, and no outbound connection to a relay is needed.
function publish(revision, setting) {
    db(`START TRANSACTION;
        SET @g=(SELECT id FROM veriq_config_groups WHERE group_key='SMTP' FOR UPDATE);
        SET @s=${setting};
        INSERT INTO veriq_config_revisions(public_id,group_id,revision,setting,digest,reason)
            VALUES(UUID(),@g,${revision},@s,UNHEX(SHA2(@s,256)),'readiness fixture');
        UPDATE veriq_config_groups SET setting=@s,revision=${revision} WHERE id=@g;
        UPDATE veriq_config_clock SET generation=${revision} WHERE singleton=1;
        INSERT INTO veriq_config_changes(generation,group_id,revision,operation)
            VALUES(${revision},@g,${revision},'publish');
        COMMIT;`);
}
try {
    assert.equal(db("SELECT generation FROM veriq_config_clock WHERE singleton=1"), "1");
    assert.equal(db("SELECT COUNT(*) FROM veriq_config_profiles"), "1");
    publish(2, "'disabled'");
    const a = await boot(process.env.VERIQ_ASSET_KEY);
    const b = await boot(randomBytes(32).toString("hex"));
    assert.deepEqual(await Promise.all([a("/ready"), b("/ready")]), [200, 200]);
    const oauth = "/api/v1/auth/oauth/config";
    assert.deepEqual(await Promise.all([a(oauth), b(oauth)]), [404, 404]);
    publish(3, "(SELECT public_id FROM veriq_config_profiles WHERE group_id=@g)");
    assert.equal(await a("/ready"), 200);
    assert.equal(await b("/ready"), 503);
    assert.equal(await b("/live"), 200);
    assert.equal(await b("/api/v1/setup"), 200);
    assert.equal(await a(oauth), 404);
    assert.ok((await b(oauth)) >= 500);
    publish(4, "'disabled'");
    assert.deepEqual(await Promise.all([a("/ready"), b("/ready")]), [200, 200]);
    assert.equal(await b(oauth), 404);
    console.log("PASS a stale consumer failed readiness, kept recovery access and rejoined after repair");
} finally {
    await Promise.all(
        children.map(async (child) => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const exited = once(child, "exit");
            child.kill("SIGTERM");
            await exited;
        }),
    );
}
