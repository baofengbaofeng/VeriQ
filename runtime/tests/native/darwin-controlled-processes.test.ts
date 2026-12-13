/**
 * This suite is allowed to run only on real macOS, and both the fixed Chrome and the B native file layer must actually
 * exist; the trusted fixture isolates Agent/outer components while retaining the real CLI, direct child, public browser
 * connection, and original object exit, and does not claim from this that the complete business flow, installation
 * entry point, or entire platform is ready.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { chromium, type BrowserServer } from "playwright-core";
import type { ChildProcess } from "node:child_process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { ProcessSupervisor, type OwnedProcess } from "../../src/execution/processes.ts";
import { ProcessRecords } from "../../src/execution/records.ts";
import { requireStoppedHistory } from "../../src/execution/stopped-history.ts";
import { darwinNative, type DarwinPrivateDirectory, type DarwinPrivateFile } from "../../src/native/darwin.ts";

assert.equal(process.platform, "darwin", "This suite requires actual macOS; Linux is not substitute evidence");
const worker = fileURLToPath(new URL("../fixtures/darwin-controlled-worker.mjs", import.meta.url));

/**
 * Native member methods may have non-writable properties, so the test only delegates through ordinary objects and binds
 * the real B receiver without modifying the NAPI instance; each read/write, flush, and close still executes the actual
 * native implementation, and bounded overrides are used only to observe the real File lifecycle or to inject an
 * indeterminate result after a real publication.
 */
function delegateDirectory(
    directory: DarwinPrivateDirectory,
    overrides: Partial<DarwinPrivateDirectory>,
): DarwinPrivateDirectory {
    return {
        read: directory.read.bind(directory),
        entries: directory.entries.bind(directory),
        archiveAttempt: directory.archiveAttempt.bind(directory),
        createExclusive: directory.createExclusive.bind(directory),
        replace: directory.replace.bind(directory),
        remove: directory.remove.bind(directory),
        close: directory.close.bind(directory),
        ...overrides,
    };
}

/**
 * The original BrowserServer and actual Chrome objects are additionally retained by the test for reliable cleanup after
 * faults, and the wrapper still executes the real public launchServer and checks the sandbox and endpoint constraints;
 * finally only operates on the original objects obtained in this run and waits for exit, without scanning PIDs or
 * deleting logs still needed by a writer that has not exited.
 */
async function fixture(
    run: (f: {
        root: string;
        work: string;
        processes: ProcessSupervisor;
        id: string;
        launch: (
            scenario?: string,
            kind?: "TEST" | "VALIDATE" | "CLEANUP",
            prepare?: (
                context: import("../../src/execution/darwin-source.ts").DarwinLaunchContext,
            ) => Promise<void> | void,
        ) => Promise<OwnedProcess>;
        servers: BrowserServer[];
    }) => Promise<void>,
    timeoutMs = 30000,
) {
    const source = await import("../../src/execution/darwin-source.ts").catch((error) => {
        if (error.code === "ERR_MODULE_NOT_FOUND") return {};
        throw error;
    });
    assert.ok("createDarwinSource" in source, "actual Darwin source ownership capability must be implemented");
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-c2b1-"));
    const work = join(root, "work");
    await mkdir(work, { mode: 0o700 });
    const servers: BrowserServer[] = [],
        exits: Promise<unknown>[] = [];
    const previousSecret = process.env.VERIQ_AGENT_TEST_SECRET;
    process.env.VERIQ_AGENT_TEST_SECRET = "public-fixture-agent-only-secret";
    const children: { child: ChildProcess; exited: Promise<void> }[] = [];
    const originalSpawn = childProcess.spawn;
    childProcess.spawn = ((...args: Parameters<typeof childProcess.spawn>) => {
        const child = originalSpawn(...args);
        if (child.pid)
            children.push({
                child,
                exited: new Promise<void>((resolve) => {
                    child.once("exit", () => resolve());
                }),
            });
        return child;
    }) as typeof childProcess.spawn;
    syncBuiltinESMExports();
    const launchServer = chromium.launchServer.bind(chromium);
    chromium.launchServer = async (options) => {
        assert.equal(options?.executablePath, chromium.executablePath());
        assert.equal(options?.chromiumSandbox, true);
        assert.equal(options?.host, "127.0.0.1");
        assert.equal(options?.port, 0);
        assert.ok(!options?.args?.includes("--no-sandbox"));
        for (const key of ["NODE_OPTIONS", "DEBUG", "DYLD_INSERT_LIBRARIES", "VERIQ_AGENT_TEST_SECRET"])
            assert.equal(options?.env?.[key], undefined);
        assert.deepEqual(Object.keys(requirePresent(options.env)).sort(), ["HOME", "LANG", "PATH", "TMPDIR"]);
        assert.ok(requirePresent(requirePresent(options.env).HOME).startsWith(root + "/"));
        assert.ok(requirePresent(requirePresent(options.env).TMPDIR).startsWith(root + "/"));
        const server = await launchServer(options);
        servers.push(server);
        const child = server.process();
        exits.push(
            new Promise((resolve) => {
                if (child.exitCode !== null || child.signalCode !== null) resolve(undefined);
                else child.once("exit", resolve);
            }),
        );
        return server;
    };
    const id = randomUUID();
    let processes: ProcessSupervisor | undefined;
    try {
        const capability = await source.createDarwinSource({
            temporaryDirectory: root,
            stopTimeoutMs: timeoutMs,
        });
        processes = new ProcessSupervisor(join(root, "processes"), 500, undefined, capability);
        const owned: ChildProcess[] = [];
        await run({
            root,
            work,
            processes,
            id,
            servers,
            async launch(scenario = "normal", kind = "TEST", prepare) {
                const result = await requirePresent(processes).start(
                    id,
                    {
                        executable: process.execPath,
                        args: [worker, join(work, "invocation.json")],
                        cwd: work,
                        env: { PATH: "/usr/bin:/bin" },
                    },
                    {
                        kind,
                        ownerGeneration: 7,
                        async prepare(context) {
                            context.publish(
                                "invocation.json",
                                Buffer.from(
                                    JSON.stringify({
                                        kind,
                                        scenario,
                                        work,
                                        controlled: context.controlled,
                                        wsEndpoint: context.wsEndpoint,
                                    }),
                                ),
                            );
                            await prepare?.(context);
                        },
                    },
                );
                owned.push(result.child);
                return result;
            },
        });
        for (const child of owned)
            assert.ok(
                child.exitCode !== null || child.signalCode !== null,
                "fixture must observe outer exit before cleanup",
            );
    } finally {
        await processes?.terminateAttempt(id, "TEST_FINALLY");
        for (const server of servers) {
            const child = server.process();
            if (child.exitCode === null && child.signalCode === null) await server.kill();
        }
        for (const { child } of children)
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await Promise.all(children.map(({ exited }) => exited));
        await Promise.all(exits);
        chromium.launchServer = launchServer;
        childProcess.spawn = originalSpawn;
        syncBuiltinESMExports();
        if (previousSecret === undefined) delete process.env.VERIQ_AGENT_TEST_SECRET;
        else process.env.VERIQ_AGENT_TEST_SECRET = previousSecret;
        await rm(root, { recursive: true, force: true });
    }
}

/**
 * The normal path explicitly refuses proof while the real outer and Chrome are still alive, then generates a private
 * pairing from the log and actual exit, and a rebuilt supervisor without startup capability can still confirm
 * read-only; endpoints can exist only in the private work configuration and cannot enter any process proof or log.
 */
for (const scenario of ["normal", "business-failure"])
    test(`actual native Chrome and controlled CLI ${scenario} commit read-only restart proof`, async () =>
        fixture(async ({ root, processes, id, launch, servers }) => {
            const owned = await launch(scenario);
            await assert.rejects(owned.firstLine(), /PROCESS_NO_OUTPUT/);
            assert.equal(await processes.confirmStopped(id), false);
            assert.equal(await processes.isRunning(owned.pid), true);
            assert.equal(servers.length, 1);
            owned.send({ type: "START" });
            assert.equal((await owned.exited).code, scenario === "normal" ? 0 : 1);
            const receipt = await processes.terminateAttempt(id, "COMPLETED");
            assert.equal(receipt.processStopped, true);
            assert.equal(receipt.processStopScope, "CONTROLLED_WORKER_BROWSER");
            const restarted = new ProcessSupervisor(join(root, "processes"));
            assert.equal(await restarted.confirmStopped(id), true);
            await assert.rejects(restarted.isRunning(owned.pid), /UNKNOWN/);
            await assert.rejects(
                restarted.start(randomUUID(), {
                    executable: process.execPath,
                    args: [],
                    cwd: root,
                }),
                /UNSUPPORTED/,
            );
            const forbidden = [
                requirePresent(servers[0]).wsEndpoint(),
                new URL(requirePresent(servers[0]).wsEndpoint()).pathname,
            ];
            for (const file of [
                join(root, "processes", `${id}.process.json`),
                join(root, "processes", `${id}.controlled.json`),
                join(root, "controlled-journals", id, "command.jsonl"),
                join(root, "controlled-journals", id, "cli.jsonl"),
            ]) {
                const bytes = await readFile(file, "utf8");
                for (const secret of forbidden) assert.ok(!bytes.includes(secret));
            }
            assert.deepEqual(
                (await readdir(join(root, "processes"))).sort(),
                [`${id}.controlled.json`, `${id}.process.json`].sort(),
            );
        }));

/**
 * The two jobs explicitly without a browser still run the real command prefix and the CLI raw log stays empty, and the
 * proof must retain the planned absence rather than infer absence from a lost object; reusing an Attempt already
 * occupied must not overwrite any old identity, log, or committed stop proof.
 */
for (const kind of ["VALIDATE", "CLEANUP"] as const)
    test(`${kind} records explicit browser absence and empty CLI journal`, async () =>
        fixture(async ({ root, processes, id, launch, servers }) => {
            const owned = await launch("normal", kind);
            owned.send({ type: "START" });
            await owned.exited;
            assert.equal((await processes.terminateAttempt(id, "COMPLETED")).processStopped, true);
            assert.equal(servers.length, 0);
            assert.equal((await readFile(join(root, "controlled-journals", id, "cli.jsonl"))).length, 0);
            assert.equal(
                JSON.parse(await readFile(join(root, "processes", `${id}.controlled.json`), "utf8")).chrome,
                null,
            );
            await assert.rejects(launch("normal", kind), /ALREADY|EXISTS/);
        }));

/**
 * The CLI itself proves through a local socket barrier that SIGINT handling is installed and the page operation is
 * complete, then the parent layer first persists authorization and then cancels and accepts only the normal one hundred
 * thirty; the presence of an ACK does not participate in the stop judgment, and the direct child, CLI, outer, and
 * Chrome must all actually exit.
 */
test("authorized cancellation closes actual CLI, outer and Chrome before proof", async () =>
    fixture(async ({ work, processes, id, launch }) => {
        let accept!: (socket: Socket) => void;
        const ready = new Promise<Socket>((resolve) => {
            accept = resolve;
        });
        const sockets: Socket[] = [];
        const server = createServer((socket) => {
            sockets.push(socket);
            socket.once("data", () => accept(socket));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const owned = await launch("cancel", "TEST", (context) => {
                context.publish(
                    "invocation.json",
                    Buffer.from(
                        JSON.stringify({
                            kind: "TEST",
                            scenario: "cancel",
                            work,
                            controlled: context.controlled,
                            wsEndpoint: context.wsEndpoint,
                            port: address.port,
                        }),
                    ),
                );
            });
            owned.send({ type: "START" });
            await ready;
            const first = processes.terminateAttempt(id, "CANCELLED"),
                second = processes.terminateAttempt(id, "REPEATED");
            assert.equal(first, second);
            assert.equal((await first).processStopped, true);
            assert.equal((await owned.exited).code, 130);
        } finally {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }));

/**
 * The real outer that has not yet published START already has the control listener installed, and stopping must first
 * obtain a matching cancellation ACK to privately release the gate into the cancellation branch; if this test receives
 * a business START or executes any command it cannot obtain the expected empty-prefix seal, and the ACK itself cannot
 * replace an actual exit.
 */
test("bound cancellation before business START seals empty prefix and actually exits", async () =>
    fixture(async ({ root, processes, id, launch }) => {
        const owned = await launch();
        const stopped = processes.terminateAttempt(id, "CANCELLED_BEFORE_START");
        assert.throws(() => owned.send({ type: "START" }), /STOPPING/);
        assert.equal((await stopped).processStopped, true);
        assert.equal((await owned.exited).code, 130);
        const value = JSON.parse(await readFile(join(root, "processes", `${id}.controlled.json`), "utf8"));
        assert.equal(value.journals.commands.count, 0);
        assert.equal(value.journals.cli.bytes, 0);
        const trace = (await readFile(join(root, "work", "gate.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line).type);
        assert.deepEqual(trace, ["CANCEL_INSTALLED", "ACK_SENT", "START_RECEIVED", "GATE_RELEASED"]);
    }));

/**
 * An erroneous or missing ACK cannot release the already-cancelled START gate, and the fixture, like the production
 * Worker, continues only after an independent START message; the deadline is not extended and cleanup uses only real
 * held objects, and a positive stop proof cannot be obtained from an ACK, the outer eventually being force-stopped, or
 * an empty CLI log.
 */
for (const scenario of ["missing-ack", "stale-ack"])
    test(`${scenario} keeps the actual pre-START gate closed`, async () =>
        fixture(async ({ root, processes, id, launch }) => {
            const owned = await launch(scenario, "VALIDATE");
            assert.equal((await processes.terminateAttempt(id, "CANCELLED_BEFORE_START")).processStopped, false);
            await owned.exited;
            const trace = (await readFile(join(root, "work", "gate.jsonl"), "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line).type);
            assert.ok(trace.includes("CANCEL_INSTALLED"));
            assert.ok(!trace.includes("START_RECEIVED"));
            assert.ok(!trace.includes("GATE_RELEASED"));
            const commands = await readFile(join(root, "controlled-journals", id, "command.jsonl"), "utf8");
            assert.ok(!commands.includes('"type":"INTENT"'));
            assert.ok(!commands.includes('"type":"SEAL"'));
        }, 1500));

/**
 * This component-fault fixture actually holds, in the test parent process, a Node writer that inherits the same CLI log
 * fd4, and makes the registered outer exit before sealing; it verifies that the original B File cannot be reclaimed
 * while an unknown writer is still alive, and explicitly does not impersonate the real outer-to-CLI orphan ancestor
 * chain or an Agent operating system crash.
 */
test("unsealed outer exit retains the original CLI File while an inherited writer is alive", async () => {
    const native = darwinNative(),
        open = native.openPrivateDirectory.bind(native);
    let original: DarwinPrivateFile | undefined,
        closeCalls = 0;
    native.openPrivateDirectory = (path, create) => {
        const directory = open(path, create);
        if (!path.includes("/controlled-journals/") || !create) return directory;
        return delegateDirectory(directory, {
            createExclusive(name) {
                const file = directory.createExclusive(name);
                if (name !== "cli.jsonl") return file;
                original = file;
                return {
                    get fd() {
                        return file.fd;
                    },
                    read: file.read.bind(file),
                    close() {
                        closeCalls++;
                        file.close();
                    },
                };
            },
        });
    };
    try {
        await fixture(async ({ processes, id, launch, root }) => {
            const outer = await launch("normal", "VALIDATE");
            assert.ok(original);
            const writer = childProcess.spawn(
                process.execPath,
                [
                    "--input-type=module",
                    "-e",
                    "import {writeSync,fsyncSync} from 'node:fs'; process.on('message', message => { if(message.type" +
                        " === 'APPEND') {writeSync(4,'live-writer\\n'); fsyncSync(4); process.send({type:'APPENDED'}" +
                        ");}}); process.send({type:'WRITER_READY'});",
                ],
                { stdio: ["ignore", "ignore", "ignore", "ipc", original.fd] },
            );
            const writerExit = new Promise<void>((resolve) => writer.once("exit", () => resolve()));
            const ready = new Promise<unknown>((resolve) => writer.once("message", resolve));
            try {
                assert.deepEqual(await ready, { type: "WRITER_READY" });
                outer.child.kill("SIGTERM");
                await outer.exited;
                assert.equal((await processes.terminateAttempt(id, "OUTER_LOST")).processStopped, false);
                const appended = new Promise<unknown>((resolve) => writer.once("message", resolve));
                writer.send({ type: "APPEND" });
                assert.deepEqual(await appended, { type: "APPENDED" });
                assert.equal(writer.exitCode, null);
                assert.equal(
                    closeCalls,
                    0,
                    "Agent must retain the original parent File owner while CLI writer is unknown",
                );
                assert.equal(original.read(1048576).toString(), "live-writer\n");
                assert.equal(await processes.confirmStopped(id), false);
                assert.ok(
                    (await readFile(join(root, "controlled-journals", id, "cli.jsonl"), "utf8")).includes(
                        "live-writer",
                    ),
                );
            } finally {
                if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
                await writerExit;
                original.close();
            }
        });
    } finally {
        native.openPrivateDirectory = open;
    }
});

/**
 * The exit code of the observed fault and the missing seal cannot be erased by a subsequent real exit, the raw log is
 * retained for investigation, and a restart can only conclude unconfirmed; the fault here belongs to a component
 * boundary, and the in-process fixture must not be treated as acceptance of a real Agent operating system crash.
 */
for (const scenario of ["missing-seal", "cli-fault", "outer-signal"])
    test(`${scenario} remains unknown after actual member exits`, async () =>
        fixture(async ({ root, processes, id, launch }) => {
            const owned = await launch(scenario);
            owned.send({ type: "START" });
            await owned.exited;
            assert.equal((await processes.terminateAttempt(id, "FAULT")).processStopped, false);
            assert.equal(await new ProcessSupervisor(join(root, "processes")).confirmStopped(id), false);
        }));

test("missing or stale actual Worker READY cannot register or publish proof", async () => {
    for (const scenario of ["no-ready", "stale-ready"])
        await fixture(async ({ root, processes, id, launch }) => {
            await assert.rejects(launch(scenario, "VALIDATE"), /READY|PROTOCOL|TIMEOUT/);
            assert.equal((await processes.terminateAttempt(id, "FAULT")).processStopped, false);
            assert.equal(await new ProcessSupervisor(join(root, "processes")).confirmStopped(id), false);
        }, 1500);
});

/**
 * The trusted publication capability of prepare supports only the two established configuration members, and parent
 * cancellation, even if it occurs during await, must prevent a later outer spawn; the persistent intent and the
 * already-started Chrome keep this path unknown, and no spawn must be fabricated just because there is no outer object.
 */
test("cancellation during preparation closes admission before a late startup can spawn outer", async () =>
    fixture(async ({ processes, id, launch }) => {
        let release!: () => void, entered!: () => void;
        const prepared = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const pause = new Promise<void>((resolve) => {
            release = resolve;
        });
        const pending = launch("normal", "TEST", async (context) => {
            assert.throws(
                () => Reflect.apply(context.publish, context, ["arbitrary.json", Buffer.from("{}")]),
                /MEMBER/,
            );
            assert.throws(() => context.publish("invocation.json", Buffer.alloc(65537)), /LIMIT/);
            entered();
            await pause;
        });
        await prepared;
        const stopped = processes.terminateAttempt(id, "CANCELLED");
        release();
        await assert.rejects(pending, /STOPPING|CLOSED/);
        assert.equal((await stopped).processStopped, false);
    }));

/**
 * Chrome can enter a positive proof only after an actual exit following persistent stop authorization, and the abnormal
 * disappearance caused by an earlier public server.kill must remain a fault; a preparation failure likewise cannot
 * return no-spawn just because the outer handle is missing, and the tests for these two paths still hold the actual
 * server for finally cleanup.
 */
test("unexpected actual Chrome exit and preparation failure stay quarantined", async () => {
    await fixture(async ({ processes, id, launch, servers }) => {
        const owned = await launch();
        await requirePresent(servers[0]).kill();
        await new Promise<void>((resolve) => {
            const child = requirePresent(servers[0]).process();
            if (child.exitCode !== null || child.signalCode !== null) resolve();
            else child.once("exit", () => resolve());
        });
        assert.equal((await processes.terminateAttempt(id, "CHROME_LOST")).processStopped, false);
        await owned.exited;
    });
    await fixture(async ({ processes, id, launch }) => {
        await assert.rejects(
            launch("normal", "TEST", () => {
                throw new Error("TEST_PREPARE_FAILED");
            }),
            /START_FAILED/,
        );
        assert.equal((await processes.terminateAttempt(id, "PREPARE_FAILED")).processStopped, false);
    });
});

/**
 * The public launchServer may have already spawned Chrome but reject before returning the handle, and the component
 * must then conservatively remain unknown rather than scanning to reclaim the object itself; the test wrapper still
 * retains the real server for finally cleanup, and this only verifies the partial-failure boundary of the public API,
 * without pretending the backend actually acquired ownership.
 */
test("public browser launch rejection after actual spawn never claims no process", async () =>
    fixture(async ({ processes, id, launch }) => {
        const trackedLaunch = chromium.launchServer;
        chromium.launchServer = async (options) => {
            await trackedLaunch(options);
            throw new Error("TEST_LAUNCH_REJECTED_AFTER_SPAWN");
        };
        try {
            await assert.rejects(launch(), /START_FAILED/);
            const receipt = await processes.terminateAttempt(id, "LAUNCH_UNKNOWN");
            assert.equal(receipt.processStopped, false);
            assert.equal(receipt.processStopScope, undefined);
        } finally {
            chromium.launchServer = trackedLaunch;
        }
    }));

/**
 * The submission fault throws an indeterminate result after the real B has published and refreshed the proof, without
 * replacing native file behavior or faking an OS exit; the process record must continue to stay at RUNNING, so that a
 * subsequent read-only recovery rejects this half-pairing, and capacity cannot be released even if the complete proof
 * bytes are already visible in the directory.
 */
test("proof publication uncertainty leaves restart history unconfirmed", async () => {
    const native = darwinNative(),
        open = native.openPrivateDirectory.bind(native);
    let publications = 0;
    native.openPrivateDirectory = (path, create) => {
        const directory = open(path, create);
        if (path.endsWith("/processes") && create) {
            const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(directory), "replace");
            console.log(
                JSON.stringify({
                    boundary: "native-directory-replace-attributes",
                    writable: descriptor?.writable ?? null,
                    configurable: descriptor?.configurable ?? null,
                }),
            );
            return delegateDirectory(directory, {
                replace(name, temporary, bytes, limit) {
                    directory.replace(name, temporary, bytes, limit);
                    if (name.endsWith(".controlled.json")) {
                        publications++;
                        throw Object.assign(new Error("TEST_COMMIT_UNCONFIRMED"), {
                            code: "COMMIT_UNCONFIRMED",
                        });
                    }
                },
            });
        }
        return directory;
    };
    try {
        await fixture(async ({ root, processes, id, launch }) => {
            const owned = await launch("normal", "VALIDATE");
            owned.send({ type: "START" });
            await owned.exited;
            assert.equal((await processes.terminateAttempt(id, "COMPLETED")).processStopped, false);
            assert.equal(publications, 1, "fault must occur after actual controlled proof publication");
            assert.equal(
                JSON.parse(await readFile(join(root, "processes", `${id}.controlled.json`), "utf8")).state,
                "CONTROLLED_STOPPED",
            );
            assert.equal(
                JSON.parse(await readFile(join(root, "processes", `${id}.process.json`), "utf8")).state,
                "RUNNING",
            );
            assert.equal(await new ProcessSupervisor(join(root, "processes")).confirmStopped(id), false);
        });
    } finally {
        native.openPrivateDirectory = open;
    }
});

/**
 * Formal history reading accepts only the two commit members corresponding to Darwin, and mixing in an old-platform
 * proof, an orphan member, or a different fence cannot pass; byte-for-byte identity before and after observation shows
 * that migration does not repair permissions, delete staging, or turn an uncertain history into a controlled stop.
 */
test("private history rejects mixed proofs, orphan members and stale claim generation read-only", async () =>
    fixture(async ({ root, processes, id, launch }) => {
        const owned = await launch("normal", "VALIDATE");
        owned.send({ type: "START" });
        await owned.exited;
        assert.equal((await processes.terminateAttempt(id, "COMPLETED")).processStopped, true);
        const attempts = join(root, "attempts");
        await mkdir(attempts, { mode: 0o700 });
        const claim = {
            jobId: randomUUID(),
            attemptId: id,
            jobKind: "VALIDATE",
            leaseToken: "public-component-history",
            fencingToken: 7,
            expiresAt: "2026-11-14T02:00:00Z",
            serverTime: "2026-11-14T01:59:00Z",
            leaseDurationMs: 60000,
            activationRequired: true,
            snapshotUrl: "https://control.example/snapshot",
            snapshotSha256: "a".repeat(64),
        };
        const history = { claim, state: "STOPPED", work: join(root, "work", id) };
        await writeFile(join(attempts, `${id}.json`), JSON.stringify(history), { mode: 0o600 });
        await requireStoppedHistory(root);
        await writeFile(
            join(attempts, `${id}.json`),
            JSON.stringify({ ...history, claim: { ...claim, jobKind: "TEST" } }),
            { mode: 0o600 },
        );
        await assert.rejects(requireStoppedHistory(root), /RECOVERY/);
        await writeFile(join(attempts, `${id}.json`), JSON.stringify(history), { mode: 0o600 });
        assert.throws(
            () =>
                new ProcessSupervisor(
                    join(root, "other-processes"),
                    500,
                    undefined,
                    {} as import("../../src/execution/darwin-source.ts").DarwinSourceCapability,
                ),
            /CAPABILITY/,
        );
        const otherId = randomUUID(),
            otherIntent = join(root, "processes", `${otherId}.process.json`);
        await writeFile(otherIntent, JSON.stringify({ state: "SPAWNING", attemptId: otherId }), {
            mode: 0o600,
        });
        assert.equal(
            await processes.confirmStopped(id),
            true,
            "another recognized active intent cannot invalidate the selected committed proof",
        );
        await assert.rejects(requireStoppedHistory(root), /RECOVERY/);
        await rm(otherIntent);
        const wrongRole = join(root, "processes", "unexpected.json");
        await writeFile(wrongRole, "{}", { mode: 0o600 });
        assert.equal(await processes.confirmStopped(id), false);
        await assert.rejects(requireStoppedHistory(root), /RECOVERY/);
        await rm(wrongRole);
        const recordPath = join(root, "processes", `${id}.process.json`),
            before = await readFile(recordPath);
        await writeFile(join(root, "processes", `${id}.drained.json`), "{}", { mode: 0o600 });
        assert.equal(await processes.confirmStopped(id), false);
        await assert.rejects(requireStoppedHistory(root), /RECOVERY/);
        assert.deepEqual(await readFile(recordPath), before);
        await rm(join(root, "processes", `${id}.drained.json`));
        await writeFile(
            join(attempts, `${id}.json`),
            JSON.stringify({ ...history, claim: { ...claim, fencingToken: 8 } }),
            { mode: 0o600 },
        );
        await assert.rejects(requireStoppedHistory(root), /RECOVERY/);
        const records = await ProcessRecords.open(join(root, "processes"));
        assert.ok(records);
        try {
            await assert.rejects(records.names(1), /LIMIT/);
        } finally {
            await records.close();
        }
    }));
