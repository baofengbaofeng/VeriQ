import assert from "node:assert/strict";
import test from "node:test";
import fs, { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateJournal } from "../src/execution/controlled-child-protocol.mjs";
import type { ObserverBinding } from "../src/execution/controlled-child-protocol.mjs";
import type { ControlledCommandOwner, HeldCommand } from "../src/execution/controlled-command.mjs";

const commandBinding: ObserverBinding = {
    version: 1,
    attemptId: "11111111-1111-1111-1111-111111111111",
    ownerGeneration: 7,
    commandSlot: "22222222-2222-2222-2222-222222222222",
    nonce: "a".repeat(64),
};
const cliBinding: ObserverBinding = {
    ...commandBinding,
    commandSlot: "33333333-3333-3333-3333-333333333333",
};

/**
 * The test borrows only two private regular files created for this run and retains every real child
 * object; final cleanup waits for the actual exit before closing descriptors. Dynamic loading lets a
 * RED case with a missing implementation fail on the public capability rather than static resolution.
 */
async function fixture(
    run: (f: {
        owner: ControlledCommandOwner;
        root: string;
        commandFd: number;
        cliFd: number;
        start: (
            role: "npm" | "compiler" | "cli",
            source: string,
            timeoutMs?: number,
            env?: NodeJS.ProcessEnv,
        ) => HeldCommand;
    }) => Promise<void>,
    kind: "TEST" | "VALIDATE" | "CLEANUP" = "TEST",
) {
    const module = await import("../src/execution/controlled-command.mjs").catch((error) => {
        if (error.code === "ERR_MODULE_NOT_FOUND") return {};
        throw error;
    });
    assert.ok("createControlledCommandOwner" in module, "direct command ownership must be implemented");
    const root = mkdtempSync(join(tmpdir(), "veriq-c2a2-"));
    const commandFd = openSync(join(root, "commands"), "wx+", 0o600);
    const cliFd = openSync(join(root, "cli"), "wx+", 0o600);
    const held: HeldCommand[] = [];
    try {
        const owner = module.createControlledCommandOwner({
            kind,
            commandBinding,
            cliBinding,
            commandJournalFd: commandFd,
            cliJournalFd: cliFd,
        });
        await run({
            owner,
            root,
            commandFd,
            cliFd,
            start(role, source, timeoutMs = 10000, env = process.env) {
                const script = join(root, role + ".mjs");
                writeFileSync(script, source);
                const command = owner.start(role, { args: [script], cwd: root, env, timeoutMs });
                held.push(command);
                return command;
            },
        });
    } finally {
        for (const command of held) {
            if (command.child.pid && command.child.exitCode === null && command.child.signalCode === null)
                command.child.kill("SIGKILL");
            if (command.child.pid) await command.exited;
        }
        closeSync(commandFd);
        closeSync(cliFd);
        rmSync(root, { recursive: true, force: true });
    }
}

/**
 * The barrier uses an ordinary local socket instead of adding extra inherited FDs to controlled
 * commands; cancellation or failure is sent only after the subject explicitly reports readiness. The
 * test always closes connections and listeners at the end rather than guessing scheduling with sleeps.
 */
async function barrier(run: (port: number, ready: Promise<Socket>) => Promise<void>) {
    let accept!: (socket: Socket) => void;
    const ready = new Promise<Socket>((resolve) => {
        accept = resolve;
    });
    const server = createServer((socket) => socket.once("data", () => accept(socket)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        await run(address.port, ready);
    } finally {
        const socket = await Promise.race([ready, Promise.resolve(undefined)]);
        socket?.destroy();
        server.close();
    }
}
const waiting =
    `import {connect} from 'node:net'; const socket=connect(Number(process.env.TEST_PORT),'127.0.0.1',(` +
    `)=>socket.write('ready')); socket.on('data',()=>socket.end());`;

/**
 * Each direct-command subject reads its parent journal to prove INTENT has been flushed, and only
 * the fixed order with the real exit of the original object is accepted at the end; a command failure
 * code of one remains a business fact and must not be treated as a management fault.
 */
test("durable intent precedes body and fixed completed prefix seals with real exit", async () => {
    await fixture(async ({ owner, start, root, commandFd }) => {
        const body =
            `import {readFileSync} from 'node:fs'; const frames=readFileSync('commands','utf8').trim().spl` +
            `it('\\n').map(JSON.parse); if(!frames.some(f=>f.type==='INTENT')) process.exit(41);`;
        const first = start("npm", body);
        assert.equal((await first.exited).code, 0);
        assert.equal((await first.result).exitCode, 0);
        assert.equal((await start("compiler", "process.exitCode=1").result).exitCode, 1);
        const result = owner.seal();
        assert.deepEqual(
            result.objects.map((entry) => [entry.slot, entry.exitCode]),
            [
                [1, 0],
                [2, 1],
            ],
        );
        assert.equal(validateJournal(readFileSync(join(root, "commands")), commandBinding).objects.length, 2);
        assert.doesNotThrow(() => fstatSync(commandFd));
        assert.throws(() => start("cli", ""), /CONTROLLED_COMMAND_ADMISSION_CLOSED/);
    });
});

/**
 * Normal CLI business codes zero and one must pass through the same real preload and final
 * validator, while unauthorized one hundred thirty and observer-only seventy-three cannot be sealed;
 * the npm and compiler in each case are actual Node child objects.
 */
for (const code of [0, 1, 130, 73])
    test(`CLI ${code} retains business code only with valid management closure`, async () => {
        await fixture(async ({ owner, start }) => {
            await start("npm", "").result;
            await start("compiler", "").result;
            const cli = start("cli", `process.exitCode=${code}`);
            if (code === 0 || code === 1) {
                assert.equal((await cli.result).exitCode, code);
                assert.equal(owner.seal().objects.length, 3);
            } else {
                await assert.rejects(cli.result, /CONTROLLED_COMMAND_CLI_INVALID/);
                await cli.exited;
                assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
            }
        });
    });

/**
 * Cancellation accepts only the complete binding of the current generation, and a repeated valid
 * cancellation does not send another signal; the actual CLI installs its SIGINT handler before
 * reporting readiness over the socket, and exiting with one hundred thirty after parent
 * authorization still requires complete journal verification.
 */
test("live CLI cancellation authorizes before SIGINT and rejects stale identities", async () => {
    await fixture(async ({ owner, start }) => {
        await start("npm", "").result;
        await start("compiler", "").result;
        await barrier(async (port, ready) => {
            const cli = start(
                "cli",
                `process.on('SIGINT',()=>{process.exitCode=130;socket.end()}); ${waiting}`,
                10000,
                { ...process.env, TEST_PORT: String(port) },
            );
            await ready;
            for (const invalid of [
                { ...commandBinding, ownerGeneration: 8 },
                { ...commandBinding, nonce: "b".repeat(64) },
                cliBinding,
                {},
            ]) {
                assert.throws(
                    () => owner.requestStop(invalid as ObserverBinding),
                    /CONTROLLED_COMMAND_CANCELLATION_REJECTED/,
                );
            }
            let signals = 0;
            const kill = cli.child.kill.bind(cli.child);
            cli.child.kill = (signal) => {
                signals++;
                return kill(signal);
            };
            owner.requestStop(commandBinding);
            owner.requestStop(commandBinding);
            assert.equal((await cli.result).exitCode, 130);
            assert.equal(signals, 1);
            assert.equal(owner.seal().objects.length, 3);
            assert.throws(() => start("cli", ""), /CONTROLLED_COMMAND_ADMISSION_CLOSED/);
        });
    });
});

/**
 * A timeout ends only management observation and never fabricates an exit; the Promise callback
 * checks before the real exit event that the independent waiter is still pending. A later actual exit
 * still retains the sticky fault, and the borrowed FD stays owned by the test throughout. The timeout
 * covers the startup phase, so it does not wait for a subject barrier that may never be reached.
 */
test("timeout rejection is not actual exit and late exit cannot clear fault", async () => {
    await fixture(async ({ owner, start, commandFd, cliFd }) => {
        const command = start("npm", "setInterval(()=>{},1000)", 300);
        let exited = false;
        void command.exited.then(() => {
            exited = true;
        });
        await assert.rejects(command.result, /CONTROLLED_COMMAND_TIMEOUT/);
        assert.equal(exited, false);
        assert.doesNotThrow(() => fstatSync(commandFd));
        assert.doesNotThrow(() => fstatSync(cliFd));
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
        assert.equal((await command.exited).signal, "SIGKILL");
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
    });
});

/**
 * For npm and the compiler, only an active cancellation of the current generation allows
 * settlement by signal; an early cancellation closes admission and may seal an empty prefix. An
 * unauthorized signal or a real spawn error both remain unknown, and ENOENT is not used to guess
 * that no spawn occurred.
 */
test("direct cancellation retains signal while unrequested signal and spawn error prevent seal", async () => {
    await fixture(async ({ owner, start }) => {
        await barrier(async (port, ready) => {
            const command = start("npm", waiting, 10000, {
                ...process.env,
                TEST_PORT: String(port),
            });
            await ready;
            owner.requestStop(commandBinding);
            assert.equal((await command.result).signal, "SIGINT");
            assert.equal(owner.seal().objects[0]?.signal, "SIGINT");
        });
    });
    await fixture(async ({ owner, start }) => {
        const command = start("npm", "setInterval(()=>{},1000)");
        command.child.once("spawn", () => command.child.kill("SIGTERM"));
        await assert.rejects(command.result, /CONTROLLED_COMMAND_EXIT_REJECTED/);
        await command.exited;
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
    });
    await fixture(async ({ owner, root }) => {
        const command = owner.start("npm", {
            args: ["-e", ""],
            cwd: join(root, "absent"),
            env: process.env,
            timeoutMs: 1000,
        });
        let exited = false;
        void command.exited.then(() => {
            exited = true;
        });
        await assert.rejects(command.result, /CONTROLLED_COMMAND_ERROR/);
        await Promise.resolve();
        assert.equal(exited, false);
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
    });
    await fixture(async ({ owner, start }) => {
        owner.requestStop(commandBinding);
        assert.throws(() => start("npm", ""), /CONTROLLED_COMMAND_ADMISSION_CLOSED/);
        assert.equal(owner.seal().objects.length, 0);
    });
});

/**
 * The fixed three-role order and kind restrictions reject invalid requests before spawn, and a
 * fault shutdown likewise admits no new commands; these tests observe private journal contents
 * directly rather than substituting product source strings for behavior.
 */
test("role order, kind limits, pending object and owner faults fail closed", async () => {
    await fixture(async ({ owner, start }) => {
        assert.throws(() => start("compiler", ""), /CONTROLLED_COMMAND_ROLE_REJECTED/);
        assert.equal(owner.seal().objects.length, 0);
    });
    for (const kind of ["VALIDATE", "CLEANUP"] as const)
        await fixture(async ({ owner, start }) => {
            await start("npm", "").result;
            await start("compiler", "").result;
            assert.throws(() => start("cli", ""), /CONTROLLED_COMMAND_ROLE_REJECTED/);
            assert.equal(owner.seal().objects.length, 2);
        }, kind);
    await fixture(async ({ owner, start }) => {
        const command = start("npm", "setInterval(()=>{},1000)");
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND_UNSETTLED/);
        owner.fail();
        assert.throws(() => start("compiler", ""), /CONTROLLED_COMMAND/);
        command.child.kill("SIGKILL");
        await assert.rejects(command.result, /CONTROLLED_COMMAND/);
        await command.exited;
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
    });
});

/**
 * npm and the compiler never inherit the activation marker or either journal file; the test checks
 * device and inode instead of a coincidentally equal slot number. A normal fork of the CLI passively
 * inherits the existing preload and cannot obtain the journal descriptors.
 */
test("direct roles cannot inherit observer marker or either private journal", async () => {
    await fixture(async ({ owner, start, commandFd, cliFd }) => {
        const identities = [fstatSync(commandFd), fstatSync(cliFd)].map((s) => [String(s.dev), String(s.ino)]);
        const inspect =
            `import {fstatSync} from 'node:fs'; if(process.env.VERIQ_CHILD_OBSERVER)process.exit(42); c` +
            `onst ids=${JSON.stringify(identities)}` +
            `; for(let fd=3;fd<128;fd++){let s;try{s=fstatSync(fd)}catch{continue}if(ids.some(([d,i])=>d===String(s` +
            `.dev)&&i===String(s.ino)))process.exit(43)}`;
        for (const role of ["npm", "compiler"] as const)
            assert.equal(
                (
                    await start(role, inspect, 10000, {
                        ...process.env,
                        VERIQ_CHILD_OBSERVER: "untrusted",
                    }).result
                ).exitCode,
                0,
            );
        assert.equal(owner.seal().objects.length, 2);
    });
});

/**
 * Journal injection replaces only the built-in write or flush functions of the test process, while
 * real files and real child objects are still executed by the product; a short write may complete,
 * but zero progress or a flush error must permanently prevent sealing, and production has no fault
 * switch.
 */
test("partial write completes while zero progress and fsync failure remain sticky", async () => {
    for (const mode of ["partial", "zero", "fsync"] as const)
        await fixture(async ({ owner, start }) => {
            const originalWrite = fs.writeSync;
            const originalSync = fs.fsyncSync;
            try {
                if (mode === "partial")
                    fs.writeSync = ((
                        fd: number,
                        buffer: Uint8Array,
                        offset: number,
                        length: number,
                        position: number,
                    ) => originalWrite(fd, buffer, offset, Math.min(3, length), position)) as typeof fs.writeSync;
                if (mode === "zero") fs.writeSync = (() => 0) as typeof fs.writeSync;
                if (mode === "fsync")
                    fs.fsyncSync = () => {
                        throw new Error("test-only");
                    };
                syncBuiltinESMExports();
                if (mode === "partial") {
                    await start("npm", "").result;
                    assert.equal(owner.seal().objects.length, 1);
                } else {
                    assert.throws(() => start("npm", ""), /CONTROLLED_COMMAND_JOURNAL_FAILED/);
                    assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
                }
            } finally {
                fs.writeSync = originalWrite;
                fs.fsyncSync = originalSync;
                syncBuiltinESMExports();
            }
        });
});

/**
 * The real fixed Playwright public CLI replaces workers after a failure without launching a browser
 * throughout; the new owner's three-member seal must also pass the CLI's actual fork journal, and
 * business failure code one must not be swallowed into management success zero.
 */
test("fixed Playwright CLI replacement workers close through new command owner", async () => {
    const require = createRequire(import.meta.url);
    await fixture(async ({ owner, start, root, cliFd }) => {
        await start("npm", "").result;
        await start("compiler", "").result;
        writeFileSync(
            join(root, "playwright.config.cjs"),
            "module.exports={fullyParallel:true,retries:0,timeout:5000,outputDir:'./results'}",
        );
        writeFileSync(
            join(root, "workers.spec.cjs"),
            `const {test,expect}=require(${JSON.stringify(require.resolve("@playwright/test"))});
            test('a failure',()=>expect(1).toBe(2));
            test('b pass',()=>expect(2).toBe(2));
            test('c replacement',()=>expect(3).toBe(3));
            test('d pass',()=>expect(4).toBe(4));`,
        );
        const cli = owner.start("cli", {
            args: [
                require.resolve("@playwright/test/cli"),
                "test",
                "--config=playwright.config.cjs",
                "--workers=1",
                "--reporter=line",
            ],
            cwd: root,
            env: process.env,
            timeoutMs: 30000,
        });
        assert.equal((await cli.result).exitCode, 1);
        assert.equal(owner.seal().objects.length, 3);
        assert.ok(validateJournal(readFileSync(cliFd), cliBinding).objects.length >= 2);
    });
});

/**
 * A missing seal, a real signal, or a cancellation received only after exit must never produce
 * management success for the CLI; prepending an exit callback only runs external listeners earlier
 * and still cannot authorize one hundred thirty once the real exit field is already visible.
 */
test("CLI missing seal, signal and late cancellation cannot become management success", async () => {
    for (const source of [
        "process.removeAllListeners('exit')",
        "process.kill(process.pid,'SIGTERM')",
        "process.exitCode=130",
    ]) {
        await fixture(async ({ owner, start }) => {
            await start("npm", "").result;
            await start("compiler", "").result;
            const cli = start("cli", source);
            if (source.includes("130")) cli.child.prependOnceListener("exit", () => owner.requestStop(commandBinding));
            await assert.rejects(cli.result, /CONTROLLED_COMMAND/);
            await cli.exited;
            assert.throws(() => owner.seal(), /CONTROLLED_COMMAND/);
        });
    }
});

/**
 * Both current-generation bindings must be structurally exact with descriptors pointing at
 * different empty private files, and later mutation of the original configuration by the caller must
 * not move the identity; these negative cases call the real FD validator directly rather than
 * fabricating file state or copying protocol parsing rules.
 */
test("configuration rejects reused files and mismatched generation before READY", async () => {
    const { createControlledCommandOwner } = await import("../src/execution/controlled-command.mjs");
    const root = mkdtempSync(join(tmpdir(), "veriq-command-binding-"));
    const commandFd = openSync(join(root, "commands"), "wx+", 0o600);
    const cliFd = openSync(join(root, "cli"), "wx+", 0o600);
    const aliasFd = openSync(join(root, "commands"), "r+");
    const options = {
        kind: "TEST" as const,
        commandBinding,
        cliBinding,
        commandJournalFd: commandFd,
        cliJournalFd: cliFd,
    };
    try {
        for (const patch of [
            { cliJournalFd: commandFd },
            { cliJournalFd: aliasFd },
            { cliBinding: commandBinding },
            { cliBinding: { ...cliBinding, ownerGeneration: 8 } },
            { cliBinding: { ...cliBinding, nonce: "b".repeat(64) } },
        ]) {
            assert.throws(
                () => createControlledCommandOwner({ ...options, ...patch }),
                /CONTROLLED_COMMAND_CONFIGURATION_INVALID/,
            );
            assert.equal(fstatSync(commandFd).size, 0);
        }
        const mutable = { ...commandBinding };
        const owner = createControlledCommandOwner({ ...options, commandBinding: mutable });
        mutable.ownerGeneration = 8;
        owner.requestStop(commandBinding);
        assert.equal(owner.seal().objects.length, 0);
    } finally {
        closeSync(commandFd);
        closeSync(cliFd);
        closeSync(aliasFd);
        rmSync(root, { recursive: true, force: true });
    }
});

/**
 * After the CLI is explicitly mapped to fd4, an ordinary fork must still keep its own fd3 IPC, and
 * the inherited preload may only be passive; the child checks the device and inode of both journals
 * one by one, so validating only environment markers cannot miss a writable inherited FD.
 */
test("owner CLI preserves ordinary fork IPC without lending either journal", async () => {
    await fixture(async ({ owner, start, root, commandFd, cliFd }) => {
        await start("npm", "").result;
        await start("compiler", "").result;
        const identities = [fstatSync(commandFd), fstatSync(cliFd)].map((s) => [String(s.dev), String(s.ino)]);
        writeFileSync(
            join(root, "fork.mjs"),
            `import {fstatSync} from 'node:fs'; let inherited=false;
            for(let fd=3;fd<128;fd++){let s;try{s=fstatSync(fd)}catch{continue}if(${JSON.stringify(identities)}.some` +
                `(([d,i])=>d===String(s.dev)&&i===String(s.ino)))inherited=true;}
            process.send({inherited,marker:process.env.VERIQ_CHILD_OBSERVER??null,imported:process.execArgv.includes` +
                `('--import')});process.disconnect();`,
        );
        const cli = start(
            "cli",
            `import {fork} from 'node:child_process';import {writeFileSync} from 'node:fs';const child=fork('./fork` +
                `.mjs');child.on('message',value=>writeFileSync('fork-result.json',JSON.stringify(value)));`,
        );
        assert.equal((await cli.result).exitCode, 0);
        assert.deepEqual(JSON.parse(readFileSync(join(root, "fork-result.json"), "utf8")), {
            inherited: false,
            marker: null,
            imported: true,
        });
        assert.equal(owner.seal().objects.length, 3);
    });
});

/**
 * A SPAWNED flush failure after the spawn has already returned must not lose the real object; the
 * management failure rejects immediately, but the actual exit is still settled by the original waiter.
 * Restoring the test flush function does not restore the seal eligibility of this owner generation.
 */
test("spawn-frame flush failure retains actual object and sticky management error", async () => {
    await fixture(async ({ owner, start }) => {
        const originalSync = fs.fsyncSync;
        const command = start("npm", "");
        try {
            fs.fsyncSync = () => {
                throw new Error("test-only");
            };
            syncBuiltinESMExports();
            await assert.rejects(command.result, /CONTROLLED_COMMAND_JOURNAL_FAILED/);
        } finally {
            fs.fsyncSync = originalSync;
            syncBuiltinESMExports();
        }
        assert.equal((await command.exited).code, 0);
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND_JOURNAL_FAILED/);
    });
});

/**
 * A synchronous construction exception has already left INTENT behind; the owner must fix the
 * management fault and throw only the public stable code, never reject a hidden promise the caller
 * cannot obtain. This case triggers the exception with real Node arguments rather than fabricating
 * events.
 */
test("synchronous spawn exception cannot leak an unobservable rejection or seal intent", async () => {
    await fixture(async ({ owner }) => {
        assert.throws(
            () =>
                owner.start("npm", {
                    args: ["-e", ""],
                    cwd: "\u0000",
                    env: process.env,
                    timeoutMs: 1000,
                }),
            /CONTROLLED_COMMAND_ERROR/,
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.doesNotThrow(() => owner.requestStop(commandBinding));
        assert.throws(() => owner.seal(), /CONTROLLED_COMMAND_ERROR/);
    });
});
