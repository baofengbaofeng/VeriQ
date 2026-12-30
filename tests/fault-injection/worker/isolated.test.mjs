// Build veriq-supervisor and install the pinned Playwright Chromium shell first.
// Trusted fixture code only. Use VERIQ_TRUSTED_TESTS=1 only on a dedicated test host
// where the Chromium sandbox cannot run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

const root = mkdtempSync(join(tmpdir(), "veriq-fault-"));
const scope = { linux: "linux_subreaper", darwin: "macos_controlled", win32: "windows_job" }[process.platform];
const binary = resolve(
    process.env.CARGO_TARGET_DIR ?? "target",
    "debug",
    process.platform === "win32" ? "veriq-supervisor.exe" : "veriq-supervisor",
);
function gone(pid) {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
after(() => rmSync(root, { recursive: true, force: true }));

async function until(path) {
    for (let i = 0; i < 600; i++) {
        if (existsSync(path)) return;
        await pause(50);
    }
    assert.fail(`timeout waiting for ${path}`);
}

async function prepare(t, script, patch = {}) {
    const attempt_id = randomUUID();
    const dir = join(root, attempt_id);
    const nonce = randomUUID();
    const child = spawn(binary, [], {
        env: { ...process.env, VERIQ_CANARY: "must-not-be-in-worker", ...patch },
        stdio: ["pipe", "pipe", "inherit"],
    });
    const done = once(child, "exit");
    t.after(() => {
        child.stdin.end();
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (command) => child.stdin.write(`${JSON.stringify(command)}\n`);
    const next = async () => {
        const line = await lines.next();
        assert.equal(
            line.done,
            false,
            existsSync(join(dir, "logs/stderr.log"))
                ? readFileSync(join(dir, "logs/stderr.log"), "utf8")
                : "missing supervisor response",
        );
        return JSON.parse(line.value);
    };
    send({
        type: "PREPARE",
        attempt_id,
        device_id: "device",
        nonce,
        fence: 7,
        dir,
        script,
        data: { message: attempt_id },
    });
    const ready = await next();
    assert.equal(ready.type, "READY");
    assert.equal(ready.supervisor_pid, child.pid);
    const prepared = read(join(dir, "prepared.json"));
    for (const key of ["attempt_id", "device_id", "fence", "nonce", "boot_id", "worker_start", "supervisor_start"])
        assert.equal(prepared[key], ready[key]);
    assert.equal(prepared.worker_pid, ready.worker_pid);
    assert.equal(prepared.supervisor_pid, child.pid);
    assert.deepEqual(prepared.sandbox, ready.sandbox);
    assert.equal(existsSync(join(dir, "activation.json")), false);
    const finish = async () => {
        const result = await next();
        assert.deepEqual(await done, [0, null]);
        assert.deepEqual(result, read(join(dir, "stopped.json")));
        assert.equal(result.type, "STOPPED");
        const { proof } = result;
        gone(ready.worker_pid);
        // The Mac provider deliberately withholds proof when authorization
        // was delivered but no browser identity could be observed.
        if (process.platform === "darwin" && result.started && !existsSync(join(dir, "controlled.json"))) {
            assert.ok(["ENGINE_UNAVAILABLE", "AGENT_DISCONNECTED"].includes(result.reason));
            assert.equal(proof, null);
            return result;
        }
        for (const key of ["supervisor_start", "worker_start", "supervisor_pid", "worker_pid", "boot_id"])
            assert.equal(proof[key], ready[key]);
        assert.equal(proof.attempt_id, attempt_id);
        assert.equal(proof.nonce, nonce);
        assert.equal(proof.fence, 7);
        assert.equal(proof.scope, scope);
        assert.ok(proof.gate_closed && proof.drained);
        if (process.platform === "darwin" && result.started) {
            assert.ok(proof.browser_pid > 1 && proof.browser_start > 0);
            gone(proof.browser_pid);
        }
        for (const artifact of result.artifacts) {
            const bytes = readFileSync(join(dir, "evidence", artifact.name));
            assert.equal(artifact.size, bytes.length);
            assert.equal(artifact.sha256, createHash("sha256").update(bytes).digest("hex"));
        }
        return result;
    };
    return {
        dir,
        child,
        finish,
        ready,
        send,
        start: (budget_ms = 45000) => send({ type: "START", budget_ms }),
    };
}

test("F04 Chromium A crashes while B keeps executing and delivers verified evidence", async (t) => {
    const prefix = `
        import fs from "node:fs";
        export default async function({page,data,expect}) {
            expect(process.env.VERIQ_CANARY).toBeUndefined();
            await page.setContent("<h1>"+data.message+"</h1>");
            fs.writeFileSync("running","yes");
            while(!fs.existsSync("resume")) await new Promise(r=>setTimeout(r,20));
    `;
    const [a, b] = await Promise.all([
        prepare(
            t,
            prefix +
                `
            const session = await page.context().browser().newBrowserCDPSession();
            await session.send("Browser.crash");
        }`,
        ),
        prepare(
            t,
            prefix +
                `
            await expect(page.locator("h1")).toHaveText(data.message);
            console.log('{"type":"ERROR","code":"BROWSER_CRASH"}');
        }`,
        ),
    ]);
    assert.notEqual(a.ready.worker_pid, b.ready.worker_pid);
    a.start();
    b.start();
    await Promise.all([a, b].map(({ dir }) => until(join(dir, "running"))));
    writeFileSync(join(a.dir, "resume"), "");
    const failed = await a.finish();
    assert.equal(failed.outcome, "ERROR");
    assert.equal(failed.reason, "BROWSER_CRASH");
    writeFileSync(join(b.dir, "resume"), "");
    const passed = await b.finish();
    assert.equal(passed.outcome, "PASSED");
    assert.deepEqual(
        passed.artifacts.map((x) => x.name),
        ["trace.zip", "screenshot.png"],
    );
});

test("download evidence uses only generated names and requires operator opt-in", async (t) => {
    const script = `export default async function({page}) {
        await page.setContent('<a download="private-employee-name.txt" href="data:text/plain,veriq-content">File</a>');
        for (let i=0;i<2;i++) {
            const ready=page.waitForEvent("download");
            await page.locator("a").click();
            await ready;
        }
    }`;
    for (const enabled of ["0", "1"]) {
        const run = await prepare(t, script, { VERIQ_RECORD_DOWNLOADS: enabled });
        run.start();
        const result = await run.finish();
        assert.equal(result.outcome, "PASSED");
        const file = result.artifacts.find((item) => item.name === "downloads.tar");
        if (enabled === "0") {
            assert.equal(file, undefined);
            continue;
        }
        assert.ok(file);
        const bytes = readFileSync(join(run.dir, "evidence", file.name));
        assert.equal(bytes.includes("private-employee-name"), false);
        assert.equal(bytes.length, 3072);
        for (let index = 0; index < 2; index++) {
            assert.equal(
                bytes.subarray(index * 1024, index * 1024 + 14).toString(),
                "download-" + (index + 1) + ".bin",
            );
            assert.equal(bytes.subarray(index * 1024 + 512, index * 1024 + 525).toString(), "veriq-content");
        }
        assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
    }
});

test("opt-in video is finalized before the attempt is sealed", async (t) => {
    const run = await prepare(
        t,
        `export default async function({page}) {
            await page.setContent("<h1>Video evidence</h1>");
            await page.waitForTimeout(500);
        }`,
        { VERIQ_RECORD_VIDEO: "1" },
    );
    run.start();
    const result = await run.finish();
    assert.equal(result.outcome, "PASSED");
    const video = result.artifacts.find((artifact) => artifact.name === "video.webm");
    assert.ok(video && video.size > 100);
    const bytes = readFileSync(join(run.dir, "evidence", video.name));
    assert.equal(bytes.subarray(0, 4).toString("hex"), "1a45dfa3");
    assert.ok(bytes.includes("webm"));
});

test("START gate, cancellation before activation and missing engine", async (t) => {
    const script = `import fs from "node:fs"; fs.writeFileSync("forbidden",""); export default async()=>{};`;
    const a = await prepare(t, script);
    a.send({ type: "CANCEL" });
    assert.equal((await a.finish()).started, false);
    assert.ok(!existsSync(join(a.dir, "forbidden")));
    const b = await prepare(t, script, { PLAYWRIGHT_BROWSERS_PATH: join(root, "missing") });
    b.start();
    assert.equal((await b.finish()).reason, "ENGINE_UNAVAILABLE");
    assert.ok(!existsSync(join(b.dir, "forbidden")));
});

test(
    "F05 a worker exceeding its V8 heap budget cannot terminate its sibling",
    { skip: process.platform !== "linux" },
    async (t) => {
        const b = await prepare(
            t,
            `
        import fs from "node:fs";
        export default async ({page, expect}) => {
            await page.setContent("<p>still alive</p>");
            fs.writeFileSync("running","yes");
            while (!fs.existsSync("resume")) await new Promise(resolve => setTimeout(resolve, 20));
            await expect(page.locator("p")).toHaveText("still alive");
        }`,
        );
        b.start();
        await until(join(b.dir, "running"));
        // A bounded allocation in the isolated worker exceeds the 384 MiB old-space
        // limit. Never size this fixture relative to the host's available memory.
        const a = await prepare(
            t,
            `
        export default async () => {
            const arrays = [];
            for (let i = 0; i < 64; ++i) arrays.push(new Array(1024 * 1024).fill(i + 0.5));
            return arrays.length;
        }`,
        );
        a.start();
        const failed = await a.finish();
        assert.equal(failed.outcome, "ERROR");
        assert.equal(failed.reason, "WORKER_OR_PROTOCOL_FAILURE");
        assert.match(readFileSync(join(a.dir, "logs/stderr.log"), "utf8"), /heap out of memory/i);
        writeFileSync(join(b.dir, "resume"), "");
        assert.equal((await b.finish()).outcome, "PASSED");
    },
);

test("F01–F03 classify assertions, exceptions and sudden worker death", async (t) => {
    for (const [code, outcome, reason] of [
        ["expect(1).toBe(2)", "FAILED", "COMPLETED"],
        ["throw Error('test error')", "ERROR", "SCRIPT_ERROR"],
        ["process.exit(2)", "ERROR", "WORKER_OR_PROTOCOL_FAILURE"],
    ]) {
        const a = await prepare(t, `export default async ({expect})=>{${code}}`);
        a.start();
        const result = await a.finish();
        assert.equal(result.outcome, outcome);
        assert.equal(result.reason, reason);
    }
});

test(
    "F06 F23 deadline kills unresponsive worker and adopted detached descendant",
    { skip: process.platform === "darwin" && "Mac proof covers only the controlled worker and browser" },
    async (t) => {
        const a = await prepare(
            t,
            `
        import fs from "node:fs";
        import {spawn} from "node:child_process";
        export default async()=>{
            const child=spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{detached:true,stdio:"ignore"});
            child.unref();
            fs.writeFileSync("pid",String(child.pid));
            while(true){}
        }
    `,
        );
        a.start();
        await until(join(a.dir, "pid"));
        const pid = read(join(a.dir, "pid"));
        process.kill(pid, 0);
        a.send({ type: "RENEW", budget_ms: 300 });
        assert.equal((await a.finish()).reason, "DEADLINE_EXCEEDED");
        gone(pid);
    },
);

async function interruptBeforeReady(t, { managed, commandsOnly, ...env } = {}) {
    const attempt = randomUUID();
    const dir = join(root, attempt);
    if (!managed) {
        env.VERIQ_WORKER = join(root, attempt + ".mjs");
        // Windows uses two named pipes. A Worker can die after opening only the command pipe.
        // Record the prepared identity as observed by the child before it exits without READY.
        const partial = `
            import { createConnection } from "node:net";
            import { readFileSync, writeFileSync } from "node:fs";
            const prepared = JSON.parse(readFileSync("prepared.json", "utf8"));
            createConnection(process.env.VERIQ_CHANNEL + "-commands", () => {
                writeFileSync("connected.json", JSON.stringify([process.pid, prepared.worker_pid]));
                process.exit(1);
            });
        `;
        writeFileSync(env.VERIQ_WORKER, commandsOnly ? partial : "process.exit(1);");
    }
    const child = spawn(binary, [], {
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => child.stdin.end());
    const done = once(child, "close");
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    const request = {
        type: "PREPARE",
        attempt_id: attempt,
        device_id: "device",
        nonce: randomUUID(),
        fence: 8,
        dir,
        script: "export default async function() {}",
        data: {},
    };
    child.stdin.write(`${JSON.stringify(request)}\n`);
    if (managed) child.stdin.end();
    assert.deepEqual(await done, [0, null]);
    const response = JSON.parse(Buffer.concat(output).toString());
    const prepared = read(join(dir, "prepared.json"));
    if (commandsOnly) {
        assert.deepEqual(read(join(dir, "connected.json")), [prepared.worker_pid, prepared.worker_pid]);
    }
    assert.equal(response.type, "STOPPED");
    assert.equal(response.started, false);
    assert.equal(response.reason, managed ? "AGENT_DISCONNECTED" : "WORKER_OR_PROTOCOL_FAILURE");
    assert.deepEqual(response, read(join(dir, "stopped.json")));
    for (const key of ["attempt_id", "device_id", "nonce", "fence"]) assert.equal(prepared[key], request[key]);
    if (managed) {
        const { id, level } = read(join(dir, "sandbox.json"));
        assert.equal(level, env.VERIQ_ISOLATION);
        assert.deepEqual(prepared.sandbox, { id, level, destroyed: false });
        assert.deepEqual(response.proof.sandbox, { id, level, destroyed: true });
    }
    for (const [key, value] of Object.entries(prepared)) {
        if (key !== "sandbox") assert.deepEqual(response.proof[key], value);
    }
    assert.equal(response.proof.drained, true);
    assert.equal(response.proof.gate_closed, true);
    assert.equal(existsSync(join(dir, "activation.json")), false);
    gone(prepared.worker_pid);
}

test("F08 the worker exits before READY with no activation and a bound stop proof", interruptBeforeReady);

test("F08 a Windows worker exits between pipe connections", { skip: process.platform !== "win32" }, (t) =>
    interruptBeforeReady(t, { commandsOnly: true }),
);

test("F08 disconnect between READY and START preserves the prepared identity", async (t) => {
    const task = await prepare(t, "export default async function() {}");
    task.child.stdin.end();
    const stopped = await task.finish();
    assert.equal(stopped.started, false);
    assert.equal(stopped.reason, "AGENT_DISCONNECTED");
    assert.equal(existsSync(join(task.dir, "activation.json")), false);
});

test("F08 agent disconnect closes the gate and saves a recovery receipt", async (t) => {
    const a = await prepare(t, "export default async()=>new Promise(()=>{})");
    a.start();
    await until(join(a.dir, "activation.json"));
    a.child.stdin.end();
    assert.equal((await a.finish()).reason, "AGENT_DISCONNECTED");
});

test("F24 stale grant after suspend cannot reach the browser", async (t) => {
    const a = await prepare(t, "export default async()=>{}");
    a.send({ type: "START", budget_ms: 60000, deadline_boot_ms: 1 });
    const result = await a.finish();
    assert.equal(result.outcome, "ERROR");
    assert.equal(result.started, false);
    assert.ok(!readFileSync(join(a.dir, "events.jsonl"), "utf8").includes("STEP_STARTED"));
});

test("F22 cancellation of a running browser closes the worker and preserves the stop proof", async (t) => {
    const a = await prepare(
        t,
        `
        import fs from "node:fs";
        export default async()=>{
            fs.writeFileSync("running","yes");
            await new Promise(()=>{});
        }
    `,
    );
    a.start();
    await until(join(a.dir, "running"));
    a.send({ type: "CANCEL" });
    const result = await a.finish();
    assert.equal(result.outcome, "CANCELLED");
    assert.equal(result.started, true);
});

test(
    "Linux quotas cannot silently fall back to an ordinary directory",
    { skip: process.platform !== "linux" },
    async () => {
        for (const delegation of [undefined, root]) {
            const id = randomUUID();
            const dir = join(root, id);
            const child = spawn(binary, [], {
                env: { ...process.env, VERIQ_CGROUP_ROOT: delegation, VERIQ_CGROUP_PIDS: "128" },
                stdio: ["pipe", "pipe", "pipe"],
            });
            const done = once(child, "exit");
            const output = [];
            child.stdout.on("data", (chunk) => output.push(chunk));
            child.stdin.end(
                JSON.stringify({
                    type: "PREPARE",
                    attempt_id: id,
                    device_id: "device",
                    nonce: randomUUID(),
                    fence: 7,
                    dir,
                    script: "export default async function() {}",
                    data: {},
                }) + "\n",
            );
            assert.deepEqual(await done, [1, null]);
            assert.equal(Buffer.concat(output).length, 0);
            assert.equal(existsSync(join(dir, "prepared.json")), false);
            assert.equal(existsSync(join(dir, "activation.json")), false);
        }
    },
);

test(
    "delegated cgroup v2 applies quotas before READY and disappears after shutdown",
    {
        skip: process.platform !== "linux" || !process.env.VERIQ_TEST_CGROUP_ROOT,
    },
    async (t) => {
        const parent = process.env.VERIQ_TEST_CGROUP_ROOT;
        const task = await prepare(t, "export default async function() {}", {
            VERIQ_CGROUP_ROOT: parent,
            VERIQ_CGROUP_CPU_MILLI: "500",
            VERIQ_CGROUP_MEMORY_MIB: "1024",
            VERIQ_CGROUP_PIDS: "256",
        });
        assert.equal(task.ready.isolation, "L2");
        const controller = readFileSync("/proc/" + task.ready.worker_pid + "/cgroup", "utf8")
            .split("\n")
            .find((line) => line.startsWith("0::"));
        const name = controller.split("/").at(-1);
        assert.match(name, /^veriq-\d+-\d+-\d+$/);
        const leaf = join(parent, name);
        const value = (file) => readFileSync(join(leaf, file), "utf8").trim();
        assert.equal(value("cpu.max"), "50000 100000");
        assert.equal(value("memory.max"), "1073741824");
        assert.equal(value("memory.oom.group"), "1");
        assert.equal(value("pids.max"), "256");
        assert.ok(value("cgroup.procs").split("\n").includes(String(task.ready.worker_pid)));
        task.send({ type: "CANCEL" });
        const terminal = await task.finish();
        assert.equal(terminal.proof.drained, true);
        assert.equal(existsSync(leaf), false);
    },
);

test(
    "managed provider rejects incomplete settings and mutable images before launch",
    { skip: process.platform !== "linux" },
    async () => {
        for (const env of [
            { VERIQ_ISOLATION: "L4" },
            { VERIQ_EXECUTOR_IMAGE: "sha256:" + "1".repeat(64) },
            { VERIQ_ISOLATION: "L3", VERIQ_EXECUTOR_IMAGE: "guest:latest", VERIQ_DOCKER_SOCKET: "/nonexistent" },
            { VERIQ_ISOLATION: "L2", VERIQ_EXECUTOR_IMAGE: "sha256:" + "1".repeat(64) },
        ]) {
            const child = spawn(binary, ["--probe-isolation"], { env, stdio: ["ignore", "pipe", "ignore"] });
            const output = [];
            child.stdout.on("data", (chunk) => output.push(chunk));
            assert.deepEqual(await once(child, "exit"), [1, null]);
            assert.equal(Buffer.concat(output).length, 0);
        }
    },
);
const managedHost = {
    skip: process.platform !== "linux" || !process.env.VERIQ_TEST_MANAGED_LEVEL,
    timeout: 60000,
};
const provider = {
    VERIQ_ISOLATION: process.env.VERIQ_TEST_MANAGED_LEVEL,
    VERIQ_EXECUTOR_IMAGE: process.env.VERIQ_TEST_MANAGED_IMAGE,
    VERIQ_DOCKER_SOCKET: process.env.VERIQ_TEST_MANAGED_SOCKET,
};
test("F08 managed disconnect before READY keeps the guest binding", managedHost, (t) =>
    interruptBeforeReady(t, { managed: true, ...provider }),
);
test("F08 managed disconnect after READY destroys the prepared guest before START", managedHost, async (t) => {
    const task = await prepare(t, "export default async function() {}", provider);
    task.child.stdin.end();
    const stopped = await task.finish();
    assert.equal(stopped.started, false);
    assert.equal(stopped.reason, "AGENT_DISCONNECTED");
    assert.equal(existsSync(join(task.dir, "activation.json")), false);
    assert.deepEqual(stopped.proof.sandbox, { ...task.ready.sandbox, destroyed: true });
});
test("managed execution requires a matching provider and confirmed destruction", managedHost, async (t) => {
    const level = provider.VERIQ_ISOLATION;
    assert.ok(["L3", "L4"].includes(level));
    const task = await prepare(t, "export default async ({page})=>{await page.setContent('<p>guest</p>')}", provider);
    assert.equal(task.ready.isolation, level);
    assert.equal(task.ready.sandbox.destroyed, false);
    const metadata = read(join(task.dir, "sandbox.json"));
    assert.equal(metadata.id, task.ready.sandbox.id);
    assert.equal(metadata.runtime, level === "L3" ? "runsc" : "io.containerd.kata.v2");
    task.start();
    const result = await task.finish();
    assert.equal(result.outcome, "PASSED");
    assert.deepEqual(result.proof.sandbox, { ...task.ready.sandbox, destroyed: true });
    assert.ok(result.artifacts.some((item) => item.name === "trace.zip"));
});
