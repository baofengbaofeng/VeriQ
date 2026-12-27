// Unix fixture. Block a real git grep on a private FIFO in place of one disposable loose object.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isolatedApi } from "../distributed/isolated-api.mjs";
import { mysql, startWorker } from "./worker-fixture.mjs";

const storage = mkdtempSync(join(tmpdir(), "veriq-diagnostics-"));
const key = randomUUID();
const repo = join(storage, key, "repo");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

function stallGit() {
    mkdirSync(repo, { recursive: true });
    git("init", "-q");
    writeFileSync(join(repo, "version.md"), "AssertionError synthetic trace");
    git("add", "version.md");
    git("-c", "user.name=QA", "-c", "user.email=qa@example.test", "commit", "-qm", "snapshot");
    const sha = git("rev-parse", "HEAD");
    assert.match(sha, /^[a-f0-9]{40}$/);
    const object = join(repo, ".git/objects", sha.slice(0, 2), sha.slice(2));
    renameSync(object, object + ".saved");
    execFileSync("mkfifo", [object]);
    return { sha, restore: () => renameSync(object + ".saved", object) };
}

function seed(workspace, account, run, sha) {
    for (const id of [workspace, account, run]) assert.match(id, /^[0-9a-f-]{36}$/);
    mysql(`START TRANSACTION;
        SET @w=(SELECT id FROM veriq_workspaces WHERE public_id='${workspace}');
        SET @u=(SELECT id FROM veriq_accounts WHERE public_id='${account}');
        INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine)
            VALUES(@w,UUID(),'fixture',UNHEX(SHA2(UUID(),256)),'test');
        SET @d=LAST_INSERT_ID();
        INSERT INTO veriq_compilations(public_id,workspace_id,
            title,source,dependencies,timeout_ms,state,engine,created_by)
            VALUES(UUID(),@w,'case','source',JSON_ARRAY(),30000,'PUBLISHED','test',@u);
        INSERT INTO veriq_publications(public_id,workspace_id,compilation_id,revision,title,
            script,digest,inventory,frozen,timeout_ms,engine,created_by)
            VALUES(UUID(),@w,LAST_INSERT_ID(),1,'case','script',UNHEX(SHA2('script',256)),
                JSON_OBJECT(),JSON_OBJECT(),30000,'test',@u);
        SET @p=LAST_INSERT_ID();
        INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,publication_id,created_by)
            VALUES(@w,'${run}',UUID(),UNHEX(SHA2(UUID(),256)),@p,@u);
        INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,state,fence,created_by)
            VALUES(@w,UUID(),LAST_INSERT_ID(),@p,0,JSON_OBJECT(),'CLOSED',1,@u);
        INSERT INTO veriq_attempts(workspace_id,public_id,runtime_id,job_id,epoch,fence,lease_hash,nonce,expires_at,
            phase,capacity,evidence,outcome,created_at,closed_at)
            VALUES(@w,UUID(),@d,LAST_INSERT_ID(),1,1,UNHEX(SHA2(UUID(),256)),UUID(),UTC_TIMESTAMP(),'CLOSED',
                'RELEASED','ACKNOWLEDGED','FAILED',UTC_TIMESTAMP(6)-INTERVAL 3 SECOND,UTC_TIMESTAMP(6));
        SET @a=LAST_INSERT_ID();
        INSERT INTO veriq_attempt_evidence_policies(workspace_id,attempt_id,is_sensitive) VALUES(@w,@a,0);
        INSERT INTO veriq_agent_profiles(workspace_id,revision,settings)
            VALUES(@w,1,'{"revision":1,"repositories":true}');
        INSERT INTO veriq_evidence_connections(workspace_id,public_id,name,kind,revision,
            enabled,settings,created_by,updated_by)
            VALUES(@w,UUID(),'Checkout','GIT',1,1,JSON_OBJECT(),@u,@u);
        INSERT INTO veriq_attempt_sources(workspace_id,attempt_id,connection_id,connection_revision,state,evidence)
            VALUES(@w,@a,LAST_INSERT_ID(),1,'READY',JSON_OBJECT('commit','${sha}','target','test'));
        INSERT INTO veriq_repository_snapshots(source_id,storage_key,size_bytes,node_name)
            VALUES(LAST_INSERT_ID(),'${key}',123,'local');
        INSERT INTO veriq_editor_queries(workspace_id,public_id,kind,revision,
            expires_at,byte_count,step_count,created_by,updated_by)
            VALUES(@w,UUID(),'DATASET_ROWS',1,UTC_TIMESTAMP(6)-INTERVAL 2 HOUR,1,0,@u,@u);
        COMMIT;`);
}

async function until(condition, message, wait = 4000) {
    const deadline = performance.now() + wait;
    while (!condition()) {
        assert(performance.now() < deadline, message);
        await sleep(80);
    }
}

const workers = [];
function readers() {
    return workers.flatMap(({ worker }) => {
        const children = spawnSync("pgrep", ["-P", String(worker.pid), "-x", "git"], { encoding: "utf8" });
        assert([0, 1].includes(children.status));
        return children.stdout.split(/\s+/).filter(Boolean);
    });
}

let calls = 0;
let revoke;
const receiver = createServer(async (request, response) => {
    calls++;
    let input = "";
    for await (const chunk of request) input += chunk;
    assert(!input.includes(key));
    if (revoke) {
        assert(input.includes("synthetic trace"));
        revoke();
    }
    const message = { content: JSON.stringify({ basis: "trace summary", suggestions: [] }) };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 8 } }));
}).listen(0, "127.0.0.1");
await once(receiver, "listening");

try {
    const { sha, restore } = stallGit();
    await isolatedApi(async ({ api }) => {
        const headers = { "content-type": "application/json" };
        async function call(path, body, status = 200, method = "POST") {
            const res = await fetch(api + "/api/v1/" + path, { method, headers, body: JSON.stringify(body) });
            assert.equal(res.status, status, path + " " + res.status);
            return res.json();
        }
        const session = await call("login", {
            email: "admin@example.test",
            password: process.env.VERIQ_ADMIN_PASSWORD,
        });
        headers.authorization = "Bearer " + session.token;
        const { workspaceId } = await call("workspaces", { requestId: randomUUID(), name: "Git " + randomUUID() });
        const prefix = "workspaces/" + workspaceId;
        const provider = await call(
            prefix + "/ai/providers",
            {
                name: "Local probe",
                adapter: "OPENAI_COMPATIBLE",
                model: "local-model",
                enabled: true,
                supportsImages: false,
                baseURL: "http://127.0.0.1:" + receiver.address().port + "/v1",
                apiKey: randomUUID(),
                monthlyBudgetUsd: 1,
                inputUsdPerMillion: 1,
                outputUsdPerMillion: 2,
                maxOutputTokens: 2048,
                maxRequestUsd: 0.5,
            },
            201,
        );
        await call(prefix + "/agent/settings", { defaultProviderId: provider.id, agentProviderId: null }, 200, "PUT");
        const chat = await call(prefix + "/agent/sessions", { title: "Diagnostics" }, 201);
        const route = prefix + "/agent/sessions/" + chat.id + "/tasks";
        const runId = randomUUID();
        seed(workspaceId, session.accountId, runId, sha);
        const task = async () => {
            const { id } = await call(route, { runId, requestId: randomUUID(), analyze: true });
            assert.match(id, /^[0-9a-f-]{36}$/);
            return id;
        };
        const id = await task();
        const state = (tid) => mysql("SELECT state FROM veriq_assistant_tasks WHERE public_id='" + tid + "'");
        const start = () => workers.push(startWorker({ VERIQ_REPOSITORIES: storage }));
        start();
        await until(() => readers().length === 1, "Expected a real git grep to read the authorized snapshot");
        const scope = "(SELECT id FROM veriq_workspaces WHERE public_id='" + workspaceId + "')";
        const event = randomUUID();
        mysql(`INSERT INTO veriq_audit_events(workspace_id,public_id,actor,operation,request_key,target)
            VALUES(${scope},'${event}','qa','test.probe',UUID(),'test');
            INSERT INTO veriq_outbox(workspace_id,event_id,topic,state,next_at)
            VALUES(${scope},LAST_INSERT_ID(),'workspace','PENDING','2001-01-01');`);
        await until(
            () =>
                mysql(`SELECT o.state FROM veriq_outbox o JOIN veriq_audit_events e
            ON o.event_id=e.id WHERE e.public_id='${event}'`) === "SENT",
            "Slow diagnostics blocked the outbox",
            2000,
        );
        start();
        await sleep(800);
        console.log("active Git readers", readers().length, "task state", state(id));
        assert.equal(readers().length, 1);
        assert.equal(state(id), "FOLLOWING");
        await until(
            () => mysql("SELECT COUNT(*) FROM veriq_editor_queries WHERE workspace_id=" + scope) === "0",
            "Slow diagnostics blocked editor cleanup",
            2000,
        );
        assert.equal(readers().length, 1);
        assert.equal(calls, 0);
        await until(() => state(id) === "COMPLETED", "Timed-out diagnosis did not degrade to the base summary", 12000);
        assert.equal(readers().length, 0);
        assert.equal(calls, 1);
        console.log("PASS one bounded Git reader, active outbox and cleanup, one model request");
        const stopped = await task();
        await until(() => readers().length === 1, "Second Git reader never started");
        await call(route + "/" + stopped + "/stop");
        await until(() => readers().length === 0, "Stopped task leaked a Git reader", 12000);
        assert.equal(state(stopped), "STOPPED");
        assert.equal(calls, 1);
        assert.equal(mysql("SELECT COUNT(*) FROM veriq_assistant_turns WHERE workspace_id=" + scope), "1");
        console.log("PASS stopped task did not reserve model budget");

        // Force an expired owner to wake up after a replacement has taken the same row.
        const stale = await task();
        await until(() => readers().length === 1, "Lease fixture did not start");
        mysql(`UPDATE veriq_assistant_tasks SET next_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND
            WHERE public_id='${stale}' AND state='FOLLOWING'`);
        await until(() => readers().length === 2, "A new worker did not claim the expired lease");
        await until(() => state(stale) === "COMPLETED", "Replacement did not complete", 12000);
        assert.equal(readers().length, 0);
        assert.equal(calls, 2);
        assert.equal(mysql("SELECT COUNT(*) FROM veriq_assistant_turns WHERE workspace_id=" + scope), "2");
        console.log("PASS expired reader did not reserve or invoke a second model");

        restore();
        revoke = () =>
            mysql("UPDATE veriq_evidence_connections SET enabled=0,revision=revision+1 WHERE workspace_id=" + scope);
        const revoked = await task();
        await until(() => state(revoked) === "FAILED", "Revoked diagnostics were published");
        assert.equal(calls, 3);
        assert.equal(mysql(`SELECT analysis IS NULL FROM veriq_assistant_tasks WHERE public_id='${revoked}'`), "1");
        console.log("PASS evidence revocation during model call prevented publication");
    });
} finally {
    await Promise.all(
        workers.map(async ({ worker, exited }) => {
            worker.kill("SIGTERM");
            await exited;
        }),
    );
    receiver.closeAllConnections();
    receiver.close();
    rmSync(storage, { recursive: true, force: true });
}
