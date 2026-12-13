import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ProcessSupervisor } from "../../src/execution/processes.ts";
import { AttemptBroker } from "../../src/execution/broker.ts";
import { windowsNative } from "../../src/native/windows.ts";
import { expectedPipeResponse } from "../support/pipe-response.ts";
import { withWindowsOwnership } from "../support/windows-ownership.ts";

/**
 * This file runs only under the real Windows native validation job, and a wrong platform fails directly rather than
 * skipping; the first round observes behavioral failure against the existing Linux-only implementation, and the same
 * cases must then pass through the actual Job and private pipe implementation, without substituting a successful
 * compilation.
 */
assert.equal(process.platform, "win32", "Native Windows acceptance requires Windows");
const addonPath = fileURLToPath(new URL("../../build/Release/veriq_native.node", import.meta.url));

/**
 * The cleanup phase waits only a bounded time and preserves the original assertion and cleanup exceptions; a timeout
 * does not mean the underlying resources have been released. When stopping cannot be proven, the test's private
 * directory must be left in place, its location recorded in the target job log, and the log must not be deleted to
 * fake a successful drain.
 */
async function boundedCleanup<T>(operation: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            Promise.resolve().then(operation),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("NATIVE_TEST_CLEANUP_TIMEOUT")), 5000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The real role Node copy must run after Job assignment completes and pass Unicode, space, and quote arguments
 * through to business code unchanged; a stop receipt can succeed only after both the root process and its actually
 * spawned descendants have exited, and must not rely solely on the current PID or process title.
 */
test("Windows guardian contains renamed role Node and drains its detached descendant", async (context) => {
    const root = await mkdtemp(join(tmpdir(), "veriq native 中文 "));
    const role = join(root, "角色 binaries", "veriq_runner.exe");
    const processes = new ProcessSupervisor(join(root, "processes"));
    const arguments_ = ["with spaces", 'quote"inside', "trailing\\", "汉字😀"];
    const previousToken = process.env.VERIQ_DEVICE_TOKEN;
    process.env.VERIQ_DEVICE_TOKEN = "synthetic-parent-secret-must-not-inherit";
    const failures: unknown[] = [];
    try {
        await mkdir(join(root, "角色 binaries"));
        await copyFile(process.execPath, role);
        const script =
            `const native=require(${JSON.stringify(addonPath)}` +
            `);const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{}` +
            `,1000)'],{detached:true,stdio:'ignore'});console.log(JSON.stringify({execPath:process.execPath,args:pr` +
            `ocess.argv.slice(1),child:c.pid,sid:native.identity(process.pid).sid,secret:process.env.VERIQ_DEVICE_T` +
            `OKEN??null}));setInterval(()=>{},1000);`;
        let owned!: Awaited<ReturnType<ProcessSupervisor["start"]>>;
        await assert.doesNotReject(async () => {
            owned = await processes.start("windows-tree", {
                executable: role,
                args: ["-e", script, ...arguments_],
                cwd: root,
                env: {
                    SystemRoot: requirePresent(process.env.SystemRoot),
                    PATH: join(requirePresent(process.env.SystemRoot), "System32"),
                },
            });
        }, "a supported Windows worker must start under native containment");
        assert(owned);
        const observed = JSON.parse(await owned.firstLine());
        assert.equal(observed.execPath, role);
        assert.deepEqual(observed.args, arguments_);
        assert.equal(observed.secret, null);
        assert.equal(observed.sid, windowsNative().sid);
        const journal = JSON.parse(await readFile(join(root, "processes/windows-tree.process.json"), "utf8"));
        assert.equal(typeof journal.startTime, "string");
        assert.match(journal.startTime, /^[0-9]+$/);
        assert.equal(typeof journal.guardianStartTime, "string");
        const stopped = await processes.terminateAttempt("windows-tree", "NATIVE_TEST_FINISHED");
        assert.equal(stopped.processStopped, true);
        assert.equal(stopped.processStopScope, "FULL_DESCENDANT_TREE");
        assert.equal(await processes.isRunning(owned.pid), false);
        assert.equal(await processes.isRunning(observed.child), false);
    } catch (error) {
        failures.push(error);
    } finally {
        if (previousToken === undefined) delete process.env.VERIQ_DEVICE_TOKEN;
        else process.env.VERIQ_DEVICE_TOKEN = previousToken;
        try {
            const receipt = await boundedCleanup(() =>
                processes.terminateAttempt("windows-tree", "NATIVE_TEST_FINALLY"),
            );
            assert.equal(receipt.processStopped, true, `Unproved cleanup: ${receipt.reason}`);
            await boundedCleanup(() => rm(root, { recursive: true, force: true }));
        } catch (error) {
            failures.push(error);
            context.diagnostic(`Native process cleanup unproved; preserve profile: ${root}`);
        }
    }
    if (failures.length) {
        throw new AggregateError(failures, "Windows lifecycle assertion or cleanup failed", {
            cause: failures[0],
        });
    }
});

/**
 * The started business keeps processing disk challenges and returns new values, and real work progress proves that
 * rejecting a wrong nonce cannot shut down the guardian control flow; only after restoring the original log does the
 * test request a legitimate drain, and every failure and unknown cleanup preserves the original evidence directory.
 */
test("Windows denied stop preserves worker progress until authentic ownership is restored", async (context) => {
    const root = await mkdtemp(join(tmpdir(), "veriq ownership 中文 "));
    const processes = new ProcessSupervisor(join(root, "processes"));
    const journalPath = join(root, "processes/ownership.process.json");
    const challengePath = join(root, "challenge.json");
    const progressPath = join(root, "progress.json");
    const failures: unknown[] = [];
    let authenticJournal: string | undefined;
    try {
        const role = join(root, "veriq_runner.exe");
        await copyFile(process.execPath, role);
        await writeFile(challengePath, "initial");
        const script =
            `const fs=require('node:fs');let sequence=0;setInterval(()=>{const challenge=fs.readFileSync` +
            `(${JSON.stringify(challengePath)},'utf8');fs.writeFileSync(${JSON.stringify(progressPath)}` +
            `,JSON.stringify({challenge,sequence:++sequence}));},20);console.log('READY');`;
        const owned = await processes.start("ownership", {
            executable: role,
            args: ["-e", script],
            cwd: root,
            env: { SystemRoot: requirePresent(process.env.SystemRoot) },
        });
        assert.equal(await owned.firstLine(), "READY");
        authenticJournal = await readFile(journalPath, "utf8");
        const journal = JSON.parse(authenticJournal);
        await writeFile(journalPath, JSON.stringify({ ...journal, nonce: randomUUID() }));
        const denied = await processes.terminateAttempt("ownership", "DENIED_OWNERSHIP_TEST");
        assert.equal(denied.processStopped, false);
        assert.equal(denied.processStopScope, undefined);
        assert.equal(denied.reason, "PROCESS_IDENTITY_UNKNOWN");
        const challenge = randomUUID();
        await writeFile(challengePath, challenge);
        let firstSequence: number | undefined;
        let lastSequence = 0;
        const deadline = performance.now() + 2000;
        while (performance.now() < deadline) {
            let progress: { challenge: string; sequence: number } | undefined;
            try {
                progress = JSON.parse(await readFile(progressPath, "utf8"));
            } catch (error) {
                if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            if (progress?.challenge === challenge) {
                firstSequence ??= progress.sequence;
                lastSequence = progress.sequence;
                if (lastSequence - firstSequence >= 25) break;
            }
            await delay(10);
        }
        context.diagnostic(`Denied-stop worker progress: ${JSON.stringify({ firstSequence, lastSequence })}`);
        assert(
            firstSequence !== undefined && lastSequence - firstSequence >= 25,
            "denied ownership must preserve sustained fresh worker progress after the stop attempt",
        );
        assert.deepEqual(processes.active(), ["ownership"]);
        await writeFile(journalPath, authenticJournal);
        const stopped = await processes.terminateAttempt("ownership", "AUTHENTIC_OWNERSHIP_TEST");
        assert.equal(stopped.processStopped, true);
        assert.equal(stopped.processStopScope, "FULL_DESCENDANT_TREE");
        assert.equal(await processes.isRunning(owned.pid), false);
        const proof = JSON.parse(await readFile(join(root, "processes/ownership.drained.json"), "utf8"));
        assert.equal(proof.state, "DRAINED");
        assert.equal(proof.nonce, journal.nonce);
        assert.equal(proof.workerStartTime, journal.startTime);
        assert.equal(proof.guardianStartTime, journal.guardianStartTime);
    } catch (error) {
        failures.push(error);
    } finally {
        try {
            if (authenticJournal) await writeFile(journalPath, authenticJournal);
            const receipt = await boundedCleanup(() =>
                processes.terminateAttempt("ownership", "OWNERSHIP_TEST_FINALLY"),
            );
            assert.equal(receipt.processStopped, true, `Unproved cleanup: ${receipt.reason}`);
            await boundedCleanup(() => rm(root, { recursive: true, force: true }));
        } catch (error) {
            failures.push(error);
            context.diagnostic(`Native ownership cleanup unproved; preserve profile: ${root}`);
        }
    }
    if (failures.length) {
        throw new AggregateError(failures, "Windows ownership assertion or cleanup failed", {
            cause: failures[0],
        });
    }
});

/**
 * The role Agent actually loads the same Node-API module in an isolated directory with no adjacent node.exe, verifying
 * that the node-gyp delayed-load hook can resolve the renamed host exports; the test harness sets a real process
 * timeout, and the result must not be produced by the original Node host on its behalf.
 */
test("Windows Node-API loads under the isolated renamed Agent executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriq agent 中文 "));
    try {
        const role = join(root, "veriq_agent.exe");
        await copyFile(process.execPath, role);
        const script =
            `const native=require(${JSON.stringify(addonPath)}` +
            `);console.log(JSON.stringify({path:process.execPath,sid:native.sid,identity:native.identity(process.pi` +
            `d)}));`;
        const { stdout } = await promisify(execFile)(role, ["-e", script], {
            cwd: root,
            timeout: 5000,
            env: { SystemRoot: requirePresent(process.env.SystemRoot) },
        });
        const observed = JSON.parse(stdout);
        assert.equal(observed.path, role);
        assert.equal(observed.sid, windowsNative().sid);
        assert.equal(observed.identity.running, true);
        assert.match(observed.identity.startTime, /^[0-9]+$/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * The current user sends raw UTF8 bytes through a real local pipe, and only a bounded request with the correct nonce
 * can reach the business handler; the receiving test introduces no TCP substitute channel, and on close waits for
 * the actual listener and connection resources to be released before cleaning up the private directory.
 */
test("Windows private broker serves a bounded Unicode request through a named pipe", async (context) => {
    const root = await mkdtemp(join(tmpdir(), "veriq pipe 中文 "));
    const broker = new AttemptBroker(join(root, "attempt.sock"), async (message) => ({
        text: message.text,
    }));
    const failures: unknown[] = [];
    const clientEvents: Array<Record<string, string | number | boolean>> = [];
    const recordClient = (event: Record<string, string | number | boolean>) => {
        if (clientEvents.length === 64) clientEvents.shift();
        clientEvents.push(event);
    };
    try {
        await assert.doesNotReject(async () => {
            await broker.open();
        }, "a private Windows broker must open without POSIX socket chmod");
        assert.match(broker.path, /^\\\\\.\\pipe\\veriq-/);
        const expected = { ok: true, value: { text: "中文😀" } };
        const response = await expectedPipeResponse(
            broker.path,
            JSON.stringify({ nonce: broker.nonce, text: "中文😀" }) + "\n",
            expected,
            recordClient,
        );
        assert.deepEqual(response, { ok: true, value: { text: "中文😀" } });
        assert.deepEqual(
            JSON.parse(
                await windowsNative().request(broker.path, JSON.stringify({ nonce: "wrong", text: "rejected" }) + "\n"),
            ),
            { ok: false, error: "ATTEMPT_IPC_FAILED" },
        );
        assert.deepEqual(
            JSON.parse(
                await windowsNative().request(
                    broker.path,
                    JSON.stringify({ nonce: broker.nonce, text: "原生客户端😀" }) + "\n",
                ),
            ),
            { ok: true, value: { text: "原生客户端😀" } },
        );
        assert.throws(
            () => new (windowsNative().PrivatePipeServer)(broker.path, () => {}),
            /NATIVE_PIPE_LISTEN_FAILED/,
        );
    } catch (error) {
        failures.push(error);
    } finally {
        try {
            await boundedCleanup(() => broker.close());
            await boundedCleanup(() => rm(root, { recursive: true, force: true }));
        } catch (error) {
            failures.push(error);
            context.diagnostic(`Native broker cleanup unproved; preserve profile: ${root}`);
        }
        try {
            context.diagnostic(`Raw pipe client events: ${JSON.stringify(clientEvents)}`);
            context.diagnostic(`Native pipe diagnostics: ${JSON.stringify(windowsNative().takePipeDiagnostics())}`);
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length) {
        throw new AggregateError(failures, "Windows broker assertion or cleanup failed", {
            cause: failures[0],
        });
    }
});

/**
 * The native test server closes the private pipe after receiving a request without writing any response, and the real
 * Windows client must preserve the pre-frame EPIPE as a failure; this case uses an independent random endpoint and
 * sends no credentials, verifying that the complete-frame fix did not become an unconditional ignore of disconnect
 * errors.
 */
test("Windows raw client rejects a native forced disconnect before any response frame", async (context) => {
    let server: { close(): void } | undefined;
    try {
        const path = "\\\\.\\pipe\\veriq-framing-" + randomUUID();
        server = new (windowsNative().PrivatePipeServer)(path, () => requirePresent(server).close());
        await assert.rejects(
            expectedPipeResponse(path, "{}\n", { ok: true }),
            (error: NodeJS.ErrnoException) => error.code === "EPIPE",
        );
    } finally {
        await boundedCleanup(async () => server?.close());
        context.diagnostic(
            `Preframe rejection native events: ${JSON.stringify(windowsNative().takePipeDiagnostics())}`,
        );
    }
});

/**
 * Closing after the service has returned a complete frame must still release the real pipe instance; even if
 * JavaScript retains the old server and reply function, the endpoint must not stay occupied. A new server must acquire
 * the first instance again and respond successfully, proving that close completion is not merely setting an in-memory
 * flag or disconnecting.
 */
test("Windows private pipe close releases the endpoint while old callbacks remain reachable", async (context) => {
    const path = "\\\\.\\pipe\\veriq-rebind-" + randomUUID();
    const servers: Array<{ close(): void }> = [];
    const replies: Array<(frame: string) => void> = [];
    const failures: unknown[] = [];
    try {
        const first = new (windowsNative().PrivatePipeServer)(path, (_frame, reply) => {
            replies.push(reply);
            reply('{"generation":1}\n');
        });
        servers.push(first);
        assert.deepEqual(await expectedPipeResponse(path, "{}\n", { generation: 1 }), {
            generation: 1,
        });
        await boundedCleanup(async () => first.close());
        const second = new (windowsNative().PrivatePipeServer)(path, (_frame, reply) => {
            reply('{"generation":2}\n');
        });
        servers.push(second);
        requirePresent(replies[0])('{"generation":0}\n');
        assert.deepEqual(await expectedPipeResponse(path, "{}\n", { generation: 2 }), {
            generation: 2,
        });
        assert.equal(replies.length, 1);
    } catch (error) {
        failures.push(error);
    } finally {
        for (const server of servers) {
            try {
                await boundedCleanup(async () => server.close());
            } catch (error) {
                failures.push(error);
            }
        }
        context.diagnostic(`Pipe rebind native events: ${JSON.stringify(windowsNative().takePipeDiagnostics())}`);
    }
    if (failures.length) {
        throw new AggregateError(failures, "Windows pipe rebind assertion or cleanup failed", {
            cause: failures[0],
        });
    }
});

/**
 * When the guardian PID in the journal points to a test process that has truly exited and is confirmed nonrunning by
 * a native query, the negative receipt must not shut down the control flow of the actually live guardian; the kernel
 * may retain exited process objects, so continuous business progress and original log drain are the facts this test
 * must verify.
 */
test("Windows nonrunning journal guardian cannot close the actual live guardian", async (context) => {
    await withWindowsOwnership(context, ["exited-guardian"], async (scenario) => {
        const probe = promisify(execFile)(scenario.role, ["-e", ""], {
            timeout: 5000,
            env: { SystemRoot: requirePresent(process.env.SystemRoot) },
        });
        const exitedPid = probe.child.pid;
        await probe;
        assert(exitedPid);
        const observed = windowsNative().identity(exitedPid);
        context.diagnostic(`Exited guardian probe identity: ${JSON.stringify({ pid: exitedPid, observed })}`);
        assert(observed === null || observed.running === false, "The replacement guardian must actually be nonrunning");
        await scenario.replaceJournal("exited-guardian", { guardianPid: exitedPid });
        const denied = await scenario.processes.terminateAttempt("exited-guardian", "NONRUNNING_GUARDIAN_TEST");
        assert.equal(denied.processStopped, false);
        assert.equal(denied.processStopScope, undefined);
        assert.equal(denied.reason, "CONTAINMENT_LOST");
        await scenario.requireProgress(["exited-guardian"]);
    });
});

/**
 * When the worker process creation time undergoes a legitimate decimal tampering, a still-authentic guardian identity
 * is not sufficient to authorize stopping that Attempt; the complete ownership relation must be verified before
 * sending a signal, and the test validates through continuous new progress after rejection that the business was not
 * stopped by mistake.
 */
test("Windows changed worker creation time cannot authorize stopping its live job", async (context) => {
    await withWindowsOwnership(context, ["worker-time"], async (scenario) => {
        const original = requirePresent(scenario.journals.get("worker-time"));
        assert.equal(typeof original.startTime, "string");
        await scenario.replaceJournal("worker-time", {
            startTime: (BigInt(original.startTime as string) + 1n).toString(),
        });
        const denied = await scenario.processes.terminateAttempt("worker-time", "CHANGED_WORKER_TIME_TEST");
        assert.equal(denied.processStopped, false);
        assert.equal(denied.processStopScope, undefined);
        await scenario.requireProgress(["worker-time"]);
    });
});

/**
 * The nonce and guardian identity of two real Attempts must not be cross-combined into stop authority, and a valid
 * nonce from the second journal must not affect either business tree; the two worker processes each accept new
 * challenges and report progress independently, and cleanup restores each exact original journal.
 */
test("Windows guardian identity and another attempt nonce cannot stop either job", async (context) => {
    await withWindowsOwnership(context, ["nonce-a", "nonce-b"], async (scenario) => {
        const first = requirePresent(scenario.journals.get("nonce-a"));
        const second = requirePresent(scenario.journals.get("nonce-b"));
        assert.notEqual(first.nonce, second.nonce);
        await scenario.replaceJournal("nonce-a", { nonce: second.nonce });
        const denied = await scenario.processes.terminateAttempt("nonce-a", "CROSS_ATTEMPT_NONCE_TEST");
        assert.equal(denied.processStopped, false);
        assert.equal(denied.processStopScope, undefined);
        await scenario.requireProgress(["nonce-a", "nonce-b"]);
    });
});
