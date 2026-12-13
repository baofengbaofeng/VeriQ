import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { workerEnvironment } from "../src/execution/worker-environment.ts";

/**
 * This case actually starts the existing worker and supplies an npm JavaScript entry with spaces and Chinese
 * characters in its path, checking that it executes through the current role Node rather than misusing a system
 * shell or a neighboring npm script; a missing compilation archive should then stop at the extraction stage.
 */
test("worker executes the supplied npm JavaScript with its role Node", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriq npm 中文 "));
    try {
        const cli = join(root, "npm cli.cjs");
        await mkdir(join(root, "tmp"));
        await writeFile(
            cli,
            "require('fs').writeFileSync('npm-observed.json', JSON.stringify({execPath:process.execPath,args:process" +
                ".argv.slice(2)}));",
        );
        await writeFile(
            join(root, "invocation.json"),
            JSON.stringify({ kind: "TEST", work: root, tmp: join(root, "tmp"), npmCli: cli }),
        );
        const child = fork(
            fileURLToPath(new URL("../src/execution/worker.mjs", import.meta.url)),
            [join(root, "invocation.json")],
            { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] },
        );
        const exit = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", resolve);
        });
        child.send({ type: "START" });
        assert.equal(await exit, 1);
        const result = await readFile(join(root, "npm-observed.json"), "utf8").catch(() => "null");
        assert.notEqual(result, "null", "the supplied npm CLI must run before archive extraction");
        const observed = JSON.parse(result);
        assert.equal(observed.execPath, process.execPath);
        assert.deepEqual(observed.args.slice(0, 3), ["ci", "--offline", "--ignore-scripts"]);
        assert.equal(
            JSON.parse(await readFile(join(root, "worker-failure.json"), "utf8")).failureCode,
            "COMPILER_EXTRACTION_FAILED",
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * The Windows environment construction verifies pure path and allowlist rules on any development host, while real
 * system process and ACL acceptance still belongs to the later target machine; this check prevents reusing a Linux
 * colon-separated PATH or copying the device token into a business child process.
 */
test("Windows worker environment uses bounded native paths without host secrets", () => {
    const result = workerEnvironment(
        "C:\\工作\\tmp",
        "C:\\工作\\provider.mjs",
        true,
        { SystemRoot: "C:\\Windows", VERIQ_DEVICE_TOKEN: "secret", PATH: "unsafe" },
        { platform: "win32", runnerExecutable: "C:\\Program Files\\VeriQ\\veriq_runner.exe" },
    );
    assert.equal(result.PATH, "C:\\Program Files\\VeriQ;C:\\Windows\\System32");
    assert.equal(result.TEMP, "C:\\工作\\tmp");
    assert.equal(result.SystemRoot, "C:\\Windows");
    assert.equal(result.VERIQ_DEVICE_TOKEN, undefined);
    assert.throws(
        () =>
            workerEnvironment(
                "C:\\tmp",
                "C:\\provider.mjs",
                true,
                { SystemRoot: "relative" },
                { platform: "win32", runnerExecutable: "C:\\veriq_runner.exe" },
            ),
        /WINDOWS_SYSTEM_ROOT_INVALID/,
    );
});

/**
 * The controlled Worker fixture provides only a few bytes of npm, compilation bridge, and archive, while the
 * actual entry still runs the audited worker and the new command owner; the parent process keeps two ordinary
 * private FDs and always waits for the outer real exit before reading and closing logs.
 */
async function controlledWorker(
    cliSource: string,
    run: (value: {
        child: import("node:child_process").ChildProcess;
        exit: Promise<number | null>;
        root: string;
        binding: import("../src/execution/controlled-child-protocol.mjs").ObserverBinding;
        commands: import("node:fs/promises").FileHandle;
        message: (type: string) => Promise<unknown>;
    }) => Promise<void>,
    options: { npmSource?: string; preloadSource?: string; componentScenario?: string } = {},
) {
    const { open } = await import("node:fs/promises");
    const { create } = await import("tar");
    const root = await mkdtemp(join(tmpdir(), "veriq-controlled-worker-"));
    await mkdir(join(root, "engine"));
    await mkdir(join(root, "tmp"));
    await mkdir(join(root, "node_modules/@playwright/test"), { recursive: true });
    await writeFile(join(root, "marker"), "compiler fixture");
    await create({ cwd: root, file: join(root, "engine/compiler.tgz"), gzip: true }, ["marker"]);
    await writeFile(join(root, "loader.mjs"), "");
    await writeFile(join(root, "npm.mjs"), options.npmSource ?? "");
    if (options.preloadSource) await writeFile(join(root, "test-preload.mjs"), options.preloadSource);
    await writeFile(
        join(root, "compile-entry.mjs"),
        "import {writeFileSync} from 'node:fs'; writeFileSync('worker-result.json',JSON.stringify({kind:'READY'}));",
    );
    await writeFile(join(root, "node_modules/@playwright/test/cli.js"), cliSource);
    const binding = {
        version: 1 as const,
        attemptId: "11111111-1111-1111-1111-111111111111",
        ownerGeneration: 7,
        commandSlot: "22222222-2222-2222-2222-222222222222",
        nonce: "a".repeat(64),
    };
    const commands = await open(join(root, "commands"), "wx+", 0o600);
    const cli = await open(join(root, "cli-journal"), "wx+", 0o600);
    let child: import("node:child_process").ChildProcess | undefined;
    let exit: Promise<number | null> | undefined;
    try {
        await writeFile(
            join(root, "invocation.json"),
            JSON.stringify({
                kind: options.componentScenario ? "VALIDATE" : "TEST",
                scenario: options.componentScenario,
                work: root,
                tmp: join(root, "tmp"),
                npmCli: join(root, "npm.mjs"),
                tsx: join(root, "loader.mjs"),
                controlled: {
                    commandBinding: binding,
                    cliBinding: { ...binding, commandSlot: "33333333-3333-3333-3333-333333333333" },
                    commandJournalFd: 5,
                    cliJournalFd: 4,
                },
            }),
        );
        child = fork(
            fileURLToPath(
                new URL(
                    options.componentScenario
                        ? "./fixtures/darwin-controlled-worker.mjs"
                        : "../src/execution/worker.mjs",
                    import.meta.url,
                ),
            ),
            [join(root, "invocation.json")],
            {
                execArgv: options.preloadSource ? ["--import", join(root, "test-preload.mjs")] : [],
                stdio: ["ignore", "ignore", "ignore", "ipc", cli.fd, commands.fd],
            },
        );
        exit = new Promise((resolve, reject) => {
            requirePresent(child).once("exit", resolve);
            requirePresent(child).once("error", reject);
        });
        /**
         * The actual READY and the test preload's gate message may arrive in the same IPC batch, so a bounded queue
         * keyed by type is built immediately after spawn; consuming READY does not discard the test barrier that
         * follows, and a real exit missing the target frame fails explicitly without changing any existing timeout
         * or cancellation assertion.
         */
        const buffered: unknown[] = [];
        const waiting = new Map<string, ((value: unknown) => void)[]>();
        child.on("message", (value) => {
            const type = String((value as { type?: unknown })?.type);
            const consume = waiting.get(type)?.shift();
            if (consume) consume(value);
            else {
                assert.ok(buffered.length < 16, "Worker control message buffer must remain bounded");
                buffered.push(value);
            }
        });
        const message = (type: string): Promise<unknown> => {
            const index = buffered.findIndex((value) => (value as { type?: unknown })?.type === type);
            if (index >= 0) return Promise.resolve(buffered.splice(index, 1)[0]);
            return new Promise((resolve, reject) => {
                const consumers = waiting.get(type) ?? [];
                consumers.push(resolve);
                waiting.set(type, consumers);
                void requirePresent(exit).then(() => reject(new Error("TEST_CONTROL_FRAME_MISSING")), reject);
            });
        };
        assert.deepEqual(await message("CONTROLLED_READY"), {
            type: "CONTROLLED_READY",
            binding,
            pid: child.pid,
        });
        await run({ child, exit, root, binding, commands, message });
    } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exit;
        await commands.close();
        await cli.close();
        await rm(root, { recursive: true, force: true });
    }
}

/**
 * A normal business failure in the real CLI must retain exit code one and seal the three commands normally, while
 * exception seventy-three writes a fixed management fault and forbids SEAL; this distinguishes business results
 * from observation integrity, and an empty catch must no longer hide CLI exceptions.
 */
test("controlled worker distinguishes CLI business failure from management fault", async () => {
    const { validateJournal } = await import("../src/execution/controlled-child-protocol.mjs");
    await controlledWorker("process.exitCode=1", async ({ child, exit, root, binding }) => {
        child.send({ type: "START" });
        assert.equal(await exit, 1);
        assert.equal(validateJournal(await readFile(join(root, "commands")), binding).objects.length, 3);
        await assert.rejects(readFile(join(root, "worker-failure.json")), { code: "ENOENT" });
    });
    await controlledWorker("throw new Error('third party secret')", async ({ child, exit, root }) => {
        child.send({ type: "START" });
        assert.equal(await exit, 73);
        assert.deepEqual(JSON.parse(await readFile(join(root, "worker-failure.json"), "utf8")), {
            failureCode: "CONTROLLED_COMMAND_MANAGEMENT_FAILED",
        });
        assert.ok(!(await readFile(join(root, "commands"), "utf8")).includes('"type":"SEAL"'));
    });
});

/**
 * A trusted cancellation may arrive before START; the Worker closes this generation's admission before ACK and
 * seals an empty prefix after START. ACK only proves the control request was accepted, and the final log must still
 * be verified by the parent side after the outer process actually exits.
 */
test("controlled worker accepts generation-bound cancellation before START", async () => {
    const { validateJournal } = await import("../src/execution/controlled-child-protocol.mjs");
    await controlledWorker("process.exitCode=0", async ({ child, exit, root, binding, message }) => {
        const ack = message("CANCEL_ACK");
        child.send({ type: "CANCEL", binding });
        assert.deepEqual(await ack, { type: "CANCEL_ACK", binding });
        child.send({ type: "START" });
        assert.equal(await exit, 130);
        assert.equal(validateJournal(await readFile(join(root, "commands")), binding).objects.length, 0);
    });
});

/**
 * The Mac component fixture must retain the production Worker's independent START gate; after the cancellation
 * ACK, the gate can still actually be observed as unreleased, and only the next START enters the empty-prefix
 * exit. This verifies fixture semantics on ordinary Node and does not treat it as evidence of the Darwin file layer
 * or Chrome ownership.
 */
test("Darwin component fixture keeps cancellation ACK separate from START release", async () => {
    await controlledWorker(
        "",
        async ({ child, exit, root, binding, message }) => {
            const ack = message("CANCEL_ACK");
            child.send({ type: "CANCEL", binding });
            assert.deepEqual(await ack, { type: "CANCEL_ACK", binding });
            const status = message("TEST_GATE_STATUS");
            child.send({ type: "TEST_GATE_STATUS" }, () => {});
            const actual = await Promise.race([status.catch(() => "EXITED"), exit.then(() => "EXITED")]);
            assert.deepEqual(actual, {
                type: "TEST_GATE_STATUS",
                released: false,
                cancelled: true,
            });
            child.send({ type: "START" });
            assert.equal(await exit, 130);
            const frames = (await readFile(join(root, "gate.jsonl"), "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line).type);
            assert.deepEqual(frames, ["CANCEL_INSTALLED", "ACK_SENT", "START_RECEIVED", "GATE_RELEASED"]);
        },
        { componentScenario: "gate-inspection" },
    );
});

/**
 * Desktop staging copies real source into an isolated small directory and computes digests; both targets load the
 * owner with ordinary Node and activate the real preload. This test installs no dependencies, does not use a
 * checkout TypeScript loader, and does not unpack the release engine.
 */
test("desktop stages and hashes the complete ordinary Node command closure twice", async () => {
    const { copyFile } = await import("node:fs/promises");
    const { execFileSync } = await import("node:child_process");
    const { createHash } = await import("node:crypto");
    const root = await mkdtemp(join(tmpdir(), "veriq-stage-closure-"));
    const names = [
        "worker.mjs",
        "provider.mjs",
        "compile-entry.mjs",
        "archive.mjs",
        "controlled-command.mjs",
        "controlled-child.mjs",
        "controlled-child-protocol.mjs",
        "controlled-child-preload.mjs",
    ];
    try {
        await mkdir(join(root, "runtime/src/execution"), { recursive: true });
        await mkdir(join(root, "runtime/build"));
        for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
            await copyFile(new URL("../../" + name, import.meta.url), join(root, name));
        }
        const out = join(root, "desktop/out");
        for (const part of ["main", "preload", "renderer"]) await mkdir(join(out, part), { recursive: true });
        for (const name of [
            "main/index.js",
            "main/agent.js",
            "main/cli.js",
            "preload/index.cjs",
            "renderer/index.html",
        ])
            await writeFile(join(out, name), "fixture");

        for (const name of names)
            await copyFile(
                fileURLToPath(new URL("../src/execution/" + name, import.meta.url)),
                join(root, "runtime/src/execution", name),
            );
        await writeFile(join(root, "runtime/build/veriq_runner"), "stage fixture");
        execFileSync(
            process.execPath,
            [fileURLToPath(new URL("../../desktop/scripts/stage-runtime.mjs", import.meta.url))],
            { cwd: join(root, "desktop"), timeout: 10000 },
        );
        const inventory = JSON.parse(await readFile(join(root, "desktop/out/runtime-files.json"), "utf8")) as {
            path: string;
            sha256: string;
        }[];
        for (const target of ["out/main", "out/execution"]) {
            for (const name of names) {
                const bytes = await readFile(join(root, "desktop", target, name));
                assert.equal(
                    inventory.find((entry) => entry.path === target + "/" + name)?.sha256,
                    createHash("sha256").update(bytes).digest("hex"),
                );
            }
            const entry = join(root, "desktop", target, "controlled-command.mjs");
            const output = execFileSync(
                process.execPath,
                [
                    "--input-type=module",
                    "-e",
                    `
                import {openSync,closeSync} from 'node:fs';
                const m=await import(${JSON.stringify(new URL("file://" + entry).href)});
                const commandFd=openSync(${JSON.stringify(join(root, target.replaceAll("/", "-") + "-commands"))},'w` +
                        `x+',0o600);
                const cliFd=openSync(${JSON.stringify(join(root, target.replaceAll("/", "-") + "-cli"))},'wx+',0o600);
                const binding={version:1,attemptId:'11111111-1111-1111-1111-111111111111',ownerGeneration:7,commandS` +
                        `lot:'22222222-2222-2222-2222-222222222222',nonce:'a'.repeat(64)};
                const owner=m.createControlledCommandOwner({kind:'TEST',commandBinding:binding,cliBinding:{...bindin` +
                        `g,commandSlot:'33333333-3333-3333-3333-333333333333'},commandJournalFd:commandFd,cliJournalF` +
                        `d:cliFd});
                for(const role of ['npm','compiler','cli'])await owner.start(role,{args:['-e',''],cwd:process.cwd(),` +
                        `env:process.env,timeoutMs:10000}).result;
                console.log(owner.seal().objects.length);closeSync(commandFd);closeSync(cliFd);
            `,
                ],
                { cwd: root, encoding: "utf8", timeout: 10000 },
            );
            assert.equal(output.trim(), "3");
            const preload = join(root, "desktop", target, "controlled-child-preload.mjs");
            assert.equal(
                execFileSync(process.execPath, ["--import", preload, "-e", "console.log('passive')"], {
                    cwd: root,
                    encoding: "utf8",
                    timeout: 10000,
                }).trim(),
                "passive",
            );
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * Deadline injection only shortens scheduling and withholds KILL for the same child object inside the real
 * Worker's test preload; after the management timeout notification, the outer layer must still wait for the actual
 * exit, and a real KILL is sent only after the barrier is released, avoiding a timeout promise posing as exit.
 */
test("controlled worker waits for actual command exit after timeout observation fails", async () => {
    const preloadSource =
        `
        import {ChildProcess} from 'node:child_process';
        const originalTimer=globalThis.setTimeout;
        globalThis.setTimeout=(fn,ms,...args)=>originalTimer(fn,ms===45000?200:ms,...args);
        const originalKill=ChildProcess.prototype.kill;
        let held;
        ChildProcess.prototype.kill=function(signal){
            if(signal==='SIGKILL'){held=this;process.send({type:'TEST_TIMEOUT_SIGNAL'});return true;}
            return originalKill.call(this,signal);
        };
        process.on('message',message=>{if(message.type==='TEST_RELEASE')originalKill.call(held,'SIGKILL');});
        process.on('newListener',event=>{if(event==='message')queueMicrotask(()=>process.send({type:'TEST_GATE_READY` +
        `'}));});
    `;
    await controlledWorker(
        "",
        async ({ child, exit, root, message }) => {
            let exited = false;
            void exit.then(() => {
                exited = true;
            });
            const gate = message("TEST_GATE_READY");
            assert.deepEqual(await gate, { type: "TEST_GATE_READY" });
            const timeoutSignal = message("TEST_TIMEOUT_SIGNAL");
            child.send({ type: "START" });
            assert.deepEqual(await timeoutSignal, { type: "TEST_TIMEOUT_SIGNAL" });
            assert.equal(exited, false);
            assert.equal(child.exitCode, null);
            assert.ok(!(await readFile(join(root, "commands"), "utf8")).includes('"type":"SEAL"'));
            child.send({ type: "TEST_RELEASE" });
            assert.equal(await exit, 73);
            assert.deepEqual(JSON.parse(await readFile(join(root, "worker-failure.json"), "utf8")), {
                failureCode: "CONTROLLED_COMMAND_MANAGEMENT_FAILED",
            });
        },
        { npmSource: "setInterval(()=>{},1000)", preloadSource },
    );
});
