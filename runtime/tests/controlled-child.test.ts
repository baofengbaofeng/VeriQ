import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs, {
    closeSync,
    fchmodSync,
    ftruncateSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trackObservedCli } from "../src/execution/controlled-child.ts";
import { validateJournal } from "../src/execution/controlled-child-protocol.mjs";
import type { ObserverBinding } from "../src/execution/controlled-child-protocol.mjs";

const preload = fileURLToPath(new URL("../src/execution/controlled-child-preload.mjs", import.meta.url));
const binding = {
    version: 1 as const,
    attemptId: "11111111-1111-1111-1111-111111111111",
    ownerGeneration: 7,
    commandSlot: "22222222-2222-2222-2222-222222222222",
    nonce: "a".repeat(64),
};

/**
 * This helper holds only the real CLI and private regular file created for this run, and after an
 * assertion failure it still waits for the same object to exit before closing the borrowed descriptor,
 * so a failing test cannot leave a writer behind or mistake a later reused slot number for the
 * original journal.
 */
async function withCli(
    source: string,
    run: (fixture: { child: ChildProcess; fd: number; root: string; exit: Promise<number | null> }) => Promise<void>,
    options: {
        marker?: string | null;
        setup?: (root: string) => string[];
        args?: string[];
        cwd?: string;
        advancedOffset?: boolean;
        readOnly?: boolean;
        mode?: number;
        prefill?: string;
    } = {},
): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), "veriq-c1-"));
    let fd = openSync(join(root, "journal"), "wx+", 0o600);
    if (options.readOnly) {
        closeSync(fd);
        fd = openSync(join(root, "journal"), "r");
    }
    if (options.advancedOffset) {
        writeSync(fd, "offset-was-not-zero");
        ftruncateSync(fd, 0);
    }
    if (options.mode !== undefined) fchmodSync(fd, options.mode);
    if (options.prefill !== undefined) writeSync(fd, options.prefill, 0);
    let child: ChildProcess | undefined;
    let exit: Promise<number | null> | undefined;
    try {
        const fixture = join(root, "cli.mjs");
        writeFileSync(fixture, source);
        const args = options.setup?.(root) ?? [];
        const env = { ...process.env };
        delete env.VERIQ_CHILD_OBSERVER;
        if (options.marker !== null) env.VERIQ_CHILD_OBSERVER = options.marker ?? JSON.stringify({ ...binding, fd: 4 });
        child = spawn(process.execPath, [...args, "--import", preload, ...(options.args ?? [fixture])], {
            cwd: options.cwd ?? root,
            env,
            stdio: ["ignore", "pipe", "pipe", "ipc", fd],
        });
        exit = new Promise((resolve, reject) => {
            requirePresent(child).once("exit", resolve);
            requirePresent(child).once("error", reject);
        });
        await run({ child, fd, root, exit });
    } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exit;
        closeSync(fd);
        rmSync(root, { recursive: true, force: true });
    }
}

/**
 * This case requires native Node to observe the real child object and synchronously persist the
 * intent before the CLI body, and the body then reads the journal at a fixed offset when spawn
 * returns, so a missed subscription or delayed write produces a visible failure.
 */
test("native preload persists intent before spawn returns and seals actual exit", async () => {
    await withCli(
        `
        import { spawn } from 'node:child_process';
        import { fstatSync, readSync } from 'node:fs';
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {stdio:'ignore'});
        const bytes = Buffer.alloc(fstatSync(4).size);
        readSync(4, bytes, 0, bytes.length, 0);
        if (!bytes.toString().includes('"type":"INTENT"')) process.exit(41);
        child.once('exit', (code) => { if (code !== 0) process.exitCode = 42; });
    `,
        async ({ exit, root }) => {
            assert.equal(await exit, 0);
            const records = readFileSync(join(root, "journal"), "utf8")
                .trimEnd()
                .split("\n")
                .map((line) => JSON.parse(line));
            assert.deepEqual(
                records.map((record) => record.type),
                ["OBSERVER_READY", "INTENT", "SPAWNED", "EXITED", "SEAL"],
            );
            assert.equal(records[3].exitCode, 0);
        },
    );
});

/**
 * This group lets the real CLI exit only after calling the parent-side composition interface, and
 * the final verification is driven by the exit of the same object; each business code is preserved
 * independently, while authorized cancellation must exactly match the current Attempt and generation
 * binding.
 */
for (const [code, authorized, ok] of [
    [0, false, true],
    [1, false, true],
    [130, true, true],
    [130, false, false],
    [73, false, false],
] as const) {
    test(`actual CLI ${code}, authorized=${authorized}, verified=${ok}`, async () => {
        await withCli(
            `process.on('message', () => { process.disconnect(); process.exitCode = ${code}; });`,
            async ({ child, fd }) => {
                const observation = trackObservedCli(child, {
                    journalFd: fd,
                    expectedBinding: binding,
                    ...(authorized ? { authorizedCancellation: binding } : {}),
                });
                child.send("finish");
                const result = await observation.verifyFinal();
                assert.equal(result.ok, ok);
                if (result.ok) assert.equal(result.exitCode, code);
            },
        );
    });
}

/**
 * Without an activation marker the same preload must be completely passive; this case round-trips
 * real fd3 IPC and lets fork automatically inherit --import, and the child verifies the marker was
 * consumed and the journal inode did not become a writable inherited descriptor.
 */
test("passive preload preserves fd3 IPC and ordinary fork has no journal descriptor", async () => {
    await withCli(
        `process.on('message', value => { process.send(value); process.disconnect(); });`,
        async ({ child, exit, root }) => {
            const message = new Promise((resolve) => child.once("message", resolve));
            child.send("ipc-is-live");
            assert.equal(await message, "ipc-is-live");
            assert.equal(await exit, 0);
            assert.equal(readFileSync(join(root, "journal")).length, 0);
        },
        { marker: null },
    );
    await withCli(
        `
        import { fork } from 'node:child_process';
        import { fstatSync, writeFileSync } from 'node:fs';
        const identity = fstatSync(4);
        writeFileSync('fork.mjs', \`import { fstatSync } from 'node:fs';
            let inherited = false;
            for (let fd = 4; fd < 128; fd++) {
                try { const s = fstatSync(fd); if (String(s.dev) === process.env.JDEV && String(s.ino) === process.e` +
            `nv.JINO) inherited = true; } catch {}
            }
            process.send({marker: process.env.VERIQ_CHILD_OBSERVER ?? null, inherited, imported: process.execArgv.in` +
            `cludes('--import')});
            process.disconnect();\`);
        const child = fork('./fork.mjs', [], {env:{...process.env,JDEV:String(identity.dev),JINO:String(identity.ino` +
            `)}});
        child.on('message', value => { process.send(value); process.disconnect(); });
    `,
        async ({ child, fd }) => {
            const observation = trackObservedCli(child, {
                journalFd: fd,
                expectedBinding: binding,
            });
            const message = new Promise((resolve) => child.once("message", resolve));
            assert.deepEqual(await message, { marker: null, inherited: false, imported: true });
            assert.equal((await observation.verifyFinal()).ok, true);
        },
    );
});

/**
 * This case triggers an error after construction, a CLI exit by signal, and a spawn after seal
 * respectively, asserting that the observer adopts a synchronous dedicated failure code or a
 * parent-side refusal; close or temporary file EOF cannot substitute for a real exit conclusion.
 */
test("ENOENT and late exit-handler spawn fail synchronously, including closed journal", async () => {
    for (const source of [
        `import {spawn} from 'node:child_process'; spawn('/veriq-no-such-command-c1', [], {stdio:'ignore'}).on('err` +
            `or',()=>{});`,
        `import {spawn} from 'node:child_process'; process.on('exit',()=>spawn(process.execPath,['-e','process.exit` +
            `(0)']));`,
        `import {spawn} from 'node:child_process'; import {closeSync} from 'node:fs'; process.on('exit',()=>{closeS` +
            `ync(4); spawn(process.execPath,['-e','process.exit(0)']);});`,
    ])
        await withCli(source, async ({ exit }) => {
            assert.equal(await exit, 73);
        });
    await withCli(`process.on('message',()=>process.kill(process.pid,'SIGTERM'));`, async ({ child, fd }) => {
        const observation = trackObservedCli(child, {
            journalFd: fd,
            expectedBinding: binding,
        });
        child.send("finish");
        assert.equal((await observation.verifyFinal()).ok, false);
    });
});

/**
 * A signal exit of an observed child object is still a real exit fact, and the parent CLI's normal
 * exit must wait for all these objects to finish; this case sends termination after a child IPC
 * readiness barrier instead of relying on a coincidentally long delay.
 */
test("child signal exit is recorded on the actual object", async () => {
    await withCli(
        `
        import {spawn} from 'node:child_process';
        const child = spawn(process.execPath, ['-e', "process.send('ready'); setInterval(()=>{},1000)"], {stdio:['ig` +
            `nore','ignore','ignore','ipc']});
        child.once('message',()=>child.kill('SIGTERM'));
    `,
        async ({ child, fd }) => {
            const observation = trackObservedCli(child, {
                journalFd: fd,
                expectedBinding: binding,
            });
            const result = await observation.verifyFinal();
            assert.equal(result.ok, true);
            if (result.ok) assert.equal(result.objects[0]?.signal, "SIGTERM");
        },
    );
});

/**
 * The marker must be JSON with exact fields and strict types, and incorrect activation cannot
 * quietly fall back to an unobserved run; the business body's sentinel appears only while the error is
 * not closed, and the test uses this to distinguish a normal business exit from an explicit fault.
 */
test("malformed activation fails closed before CLI body", async () => {
    const markers = [
        "",
        "null",
        "{}",
        JSON.stringify({ ...binding, fd: 3 }),
        JSON.stringify({ ...binding, fd: 4, extra: true }),
        JSON.stringify({ ...binding, fd: 4, nonce: "a".repeat(63) }),
        JSON.stringify({ ...binding, fd: 4, ownerGeneration: 0 }),
        JSON.stringify({
            ...binding,
            fd: 4,
            attemptId: binding.attemptId.toUpperCase().replace("111", "AAA"),
        }),
    ];
    for (const marker of markers)
        await withCli(
            `process.exit(44)`,
            async ({ exit }) => {
                assert.equal(await exit, 73);
            },
            { marker },
        );
});

/**
 * Independently handcrafted legal frames verify that the strict protocol rejects ambiguity and
 * incomplete states, and expected values do not invoke the production encoder; every negative case
 * covers a branch that might mistake an untrusted tail or an unsettled intent for a sealed journal.
 */
test("strict protocol rejects binding, sequence, encoding, roster and tail defects", () => {
    const ready = JSON.stringify({
        version: 1,
        seq: 0,
        type: "OBSERVER_READY",
        attemptId: binding.attemptId,
        ownerGeneration: 7,
        commandSlot: binding.commandSlot,
        nonce: binding.nonce,
    });
    const intent = '{"version":1,"seq":1,"type":"INTENT","slot":1}';
    const spawned = '{"version":1,"seq":2,"type":"SPAWNED","slot":1,"pid":123}';
    const exited = '{"version":1,"seq":3,"type":"EXITED","slot":1,"exitCode":0,"signal":null}';
    const seal = '{"version":1,"seq":4,"type":"SEAL"}';
    const good = `${ready}\n${intent}\n${spawned}\n${exited}\n${seal}\n`;
    assert.equal(validateJournal(Buffer.from(good), binding).objects.length, 1);
    const bad = [
        good.replace('"seq":2', '"seq":9'),
        good.replace('"slot":1,"pid"', '"slot":2,"pid"'),
        good.replace('"pid":123', '"pid":0'),
        good.replace('"exitCode":0,"signal":null', '"exitCode":0,"signal":"SIGTERM"'),
        good.replace('"ownerGeneration":7', '"ownerGeneration":8'),
        good.replace('"version":1', '"version":1,"version":1'),
        good.replace('"type":"INTENT"', '"type":"INTENT","secret":"bad"'),
        good.replace('"seq":1', '"seq":1.0'),
        good.replace('"seq":1', '"seq": 1'),
        good.replace("INTENT", "\\u0049NTENT"),
        good.replaceAll("\n", "\r\n"),
        `\ufeff${good}`,
        `${good}\n`,
        good.slice(0, -1),
        `${good}x`,
        `${ready}\n${intent}\n${seal.replace('"seq":4', '"seq":2')}\n`,
        `${ready}\n${spawned}\n`,
        `${good}${seal}\n`,
        good.replace(`${exited}\n`, ""),
        good.replace(`${ready}\n`, ""),
        `${ready}\n${" ".repeat(4096)}\n`,
        "x".repeat(1024 * 1024 + 1),
    ];
    for (const bytes of bad) assert.throws(() => validateJournal(Buffer.from(bytes), binding));
    assert.throws(() => validateJournal(Buffer.from([0xff, 0x0a]), binding));
});

/**
 * Even if the CLI body has already seen READY and the final SEAL, the parent must still wait for
 * the real exit; this case hand-writes a legal journal with no child objects and keeps the process
 * alive over IPC, then uses a timeout to prove the interface does not return success early.
 */
test("parent never accepts a seal before actual CLI exit and keeps borrowed fd open", async () => {
    const ready = JSON.stringify({ seq: 0, type: "OBSERVER_READY", ...binding });
    const bytes = `${ready}\n{"version":1,"seq":1,"type":"SEAL"}\n`;
    await withCli(
        `import {writeSync} from 'node:fs'; writeSync(4,${JSON.stringify(bytes)}` +
            `,0); process.on('message',()=>process.disconnect());`,
        async ({ child, fd }) => {
            const observation = trackObservedCli(child, {
                journalFd: fd,
                expectedBinding: binding,
                timeoutMs: 100,
            });
            const result = await observation.verifyFinal();
            assert.equal(result.ok, false);
            if (!result.ok) assert.equal(result.reason, "CLI_TIMEOUT");
            assert.doesNotThrow(() => readFileSync(fd));
            child.send("finish");
        },
        { marker: null },
    );
});

/**
 * An initially empty regular file does not guarantee a zero shared offset; this case writes then
 * truncates to retain a nonzero offset, and then requires the preload to write at an explicit position
 * and the parent to read at an explicit position, preventing an implicit cursor from creating a sparse
 * prefix or reading a false EOF.
 */
test("writer and final reader ignore a nonzero shared descriptor offset", async () => {
    await withCli(
        `process.on('message',()=>process.disconnect())`,
        async ({ child, fd }) => {
            const observation = trackObservedCli(child, {
                journalFd: fd,
                expectedBinding: binding,
            });
            child.send("finish");
            assert.equal((await observation.verifyFinal()).ok, true);
        },
        { advancedOffset: true },
    );
});

/**
 * The short-write adapter still writes each segment to the same real regular file, while zero
 * progress and a real EBADF deterministically trigger a dedicated failure; this does not fabricate
 * ChildProcess events or wait an arbitrary delay for an occasional disk error.
 */
test("real partial writes complete, zero progress, closed fsync and readonly writes fail", async () => {
    const injections = [
        {
            body:
                `const write = fs.writeSync; fs.writeSync=(fd,buf,off,len,pos)=>write(fd,buf,off,Math.min(len,3),` +
                `pos);`,
            want: 0,
        },
        { body: `fs.writeSync=()=>0;`, want: 73 },
        {
            body: `const sync = fs.fsyncSync; fs.fsyncSync=(fd)=>{fs.closeSync(fd); return sync(fd);};`,
            want: 73,
        },
    ];
    for (const injection of injections)
        await withCli(
            ``,
            async ({ exit }) => {
                assert.equal(await exit, injection.want);
            },
            {
                setup(root) {
                    const shim = join(root, "inject.mjs");
                    writeFileSync(shim, `import fs from 'node:fs'; ${injection.body}`);
                    return ["--import", shim];
                },
            },
        );
    await withCli(
        `process.exit(44)`,
        async ({ exit }) => {
            assert.equal(await exit, 73);
        },
        { readOnly: true },
    );
});

/**
 * The fixed Playwright public CLI uses two concurrent workers and replaces a worker after a failure,
 * and the test requests no browser; the parent must still retain the real business failure code one
 * and verify that every constructed object receives an actual exit record.
 */
test("fixed Playwright public CLI closes concurrent and replacement worker roster without browsers", async () => {
    const require = createRequire(import.meta.url);
    const cli = require.resolve("@playwright/test/cli");
    await withCli(
        ``,
        async ({ child, fd }) => {
            const observation = trackObservedCli(child, {
                journalFd: fd,
                expectedBinding: binding,
                timeoutMs: 30000,
            });
            const result = await observation.verifyFinal();
            assert.equal(result.ok, true, JSON.stringify(result));
            if (result.ok) {
                assert.equal(result.exitCode, 1);
                assert.ok(result.objects.length >= 3, `expected replacement workers, saw ${result.objects.length}`);
                assert.ok(
                    result.objects.every(
                        (object) => object.pid > 0 && (object.exitCode !== null || object.signal !== null),
                    ),
                );
            }
        },
        {
            args: [cli, "test", "--config=playwright.config.cjs", "--workers=2", "--reporter=line"],
            setup(root) {
                const modulePath = require.resolve("@playwright/test");
                writeFileSync(
                    join(root, "playwright.config.cjs"),
                    "module.exports={fullyParallel:false,retries:0,timeout:5000,outputDir:'./results'};",
                );
                // The two files occupy the initial workers separately: the failing test exits only after its peer
                // is ready, and the peer passes only after the replacement test writes a marker, so the second
                // worker cannot finish all the work early and skip the real replacement object.
                writeFileSync(
                    join(root, "a.spec.cjs"),
                    `const {test,expect}=require(${JSON.stringify(modulePath)});
            const {existsSync,writeFileSync}=require('node:fs');
            test('a failure replaces worker',async()=>{await expect.poll(()=>existsSync('b-ready')).toBe(true);expec` +
                        `t(1).toBe(2);});
            test('a replacement becomes ready',()=>writeFileSync('replacement-ready','ready'));`,
                );
                writeFileSync(
                    join(root, "b.spec.cjs"),
                    `const {test,expect}=require(${JSON.stringify(modulePath)});
            const {existsSync,writeFileSync}=require('node:fs');
            test('b overlaps both original and replacement',async()=>{writeFileSync('b-ready','ready');await expect.` +
                        `poll(()=>existsSync('replacement-ready')).toBe(true);});`,
                );
                return [];
            },
        },
    );
});

/**
 * The capability self-check must actually run the public channel and regular-file flush path of
 * the given Node and confirm passive inheritance and the late-spawn gate; merely validating the
 * version string or reusing this test's prebuilt success object makes the case fail.
 */
test("concrete Node capability selftest exercises real constructor, fork, flush and late gate", async () => {
    const { runControlledChildCapability } = await import("../src/execution/controlled-child-capability.ts");
    const result = await runControlledChildCapability({
        nodeExecutable: process.execPath,
        temporaryDirectory: tmpdir(),
    });
    assert.equal(result.supported, true, JSON.stringify(result));
});

/**
 * A constructed but never spawned object still has an unsettled intent, and wrong permissions and
 * a nonempty file must both be rejected before the body executes; these real-FD negative cases
 * prevent the observer from treating pre-existing data as a fresh journal merely because the
 * descriptor exists.
 */
test("unspawned constructor, nonempty file and unsafe mode cannot produce clean seal", async () => {
    await withCli(`import {ChildProcess} from 'node:child_process'; new ChildProcess();`, async ({ exit }) => {
        assert.equal(await exit, 73);
    });
    for (const options of [{ mode: 0o640 }, { mode: 0o4600 }, { prefill: "old" }]) {
        await withCli(
            `process.exit(44)`,
            async ({ exit }) => {
                assert.equal(await exit, 73);
            },
            options,
        );
    }
});

/**
 * CLI business failure code one may enter full journal verification only on a normal exit, and an
 * uncaught exception must set an observation fault even if it happens to use the same code; this
 * prevents a runtime crash from being covered by an apparently complete seal and masquerading as a
 * trusted business failure.
 */
test("uncaught CLI exception cannot be mistaken for normal business code one", async () => {
    await withCli(`throw new Error('fixture crash')`, async ({ exit }) => {
        assert.equal(await exit, 73);
    });
});

/**
 * Cancellation authorization allows normal code one hundred thirty into journal verification only
 * when it exactly matches the current generation, and late registration and a missing READY are
 * rejected respectively; here the parent interface is driven by real child-object events rather than
 * an exit number supplied by the caller.
 */
test("parent rejects stale cancellation, missed actual exit, spawn error and missing observer", async () => {
    await withCli(`process.on('message',()=>{process.disconnect();process.exitCode=130;})`, async ({ child, fd }) => {
        const observed = trackObservedCli(child, {
            journalFd: fd,
            expectedBinding: binding,
            authorizedCancellation: { ...binding, ownerGeneration: 8 },
        });
        child.send("finish");
        assert.equal((await observed.verifyFinal()).ok, false);
    });
    await withCli(``, async ({ child, fd, exit }) => {
        await exit;
        const observed = trackObservedCli(child, { journalFd: fd, expectedBinding: binding });
        assert.deepEqual(await observed.verifyFinal(), { ok: false, reason: "CLI_ALREADY_EXITED" });
    });
    await withCli(
        `process.on('message',()=>process.disconnect())`,
        async ({ child, fd }) => {
            const observed = trackObservedCli(child, { journalFd: fd, expectedBinding: binding });
            child.send("finish");
            assert.deepEqual(await observed.verifyFinal(), {
                ok: false,
                reason: "JOURNAL_INVALID",
            });
        },
        { marker: null },
    );
    const child = spawn("/veriq-no-such-node-c1", [], { stdio: "ignore" });
    const observed = trackObservedCli(child, { journalFd: -1, expectedBinding: binding });
    assert.deepEqual(await observed.verifyFinal(), { ok: false, reason: "CLI_ERROR" });
});

/**
 * Growth, truncation, or in-place rewriting during the final read must all be rejected, and
 * injection changes the same regular file only after the real positioned read returns; the
 * ChildProcess lifecycle is not modified, so the test still must wait for the actual CLI exit first.
 */
test("final snapshot rejects actual growth, truncation and same-size rewrite during read", async () => {
    for (const mutation of ["grow", "truncate", "rewrite"] as const) {
        await withCli(`process.on('message',()=>process.disconnect())`, async ({ child, fd }) => {
            const observed = trackObservedCli(child, { journalFd: fd, expectedBinding: binding });
            const original = fs.readSync;
            let changed = false;
            fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
                const result = Reflect.apply(original, fs, args) as number;
                if (args[0] === fd && !changed) {
                    changed = true;
                    if (mutation === "grow") writeSync(fd, "x", null);
                    else if (mutation === "truncate") ftruncateSync(fd, 1);
                    else writeSync(fd, "x", 0);
                }
                return result;
            }) as typeof fs.readSync;
            syncBuiltinESMExports();
            try {
                child.send("finish");
                assert.equal((await observed.verifyFinal()).ok, false);
                assert.equal(changed, true);
            } finally {
                fs.readSync = original;
                syncBuiltinESMExports();
            }
        });
    }
});

/**
 * The object-count limit covers the entire construction history rather than the number alive at
 * once, and the test independently generates strictly increasing object frames that have already
 * exited, ensuring that many replacements cannot bypass the finite roster; extra objects must be
 * rejected even if they eventually exit.
 */
test("strict protocol bounds lifetime object count", () => {
    const frames: object[] = [{ ...binding, seq: 0, type: "OBSERVER_READY" }];
    for (let slot = 1; slot <= 1025; slot++) {
        frames.push({ version: 1, seq: frames.length, type: "INTENT", slot });
        frames.push({ version: 1, seq: frames.length, type: "SPAWNED", slot, pid: 1000 + slot });
        frames.push({
            version: 1,
            seq: frames.length,
            type: "EXITED",
            slot,
            exitCode: 0,
            signal: null,
        });
    }
    frames.push({ version: 1, seq: frames.length, type: "SEAL" });
    assert.throws(() =>
        validateJournal(Buffer.from(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n"), binding),
    );
});

/**
 * The Linux-only one-shot owner adopts an intentionally left-behind test child object and reaps
 * it with pidfd, while actual CLI observation still holds the original ChildProcess in the Node
 * driver; this negative case proves that an active exit cannot cover a live roster and does not
 * constitute Mac acceptance.
 */
test(
    "Linux fixture owner reaps a live child after CLI active exit is rejected",
    { skip: process.platform !== "linux" },
    async () => {
        const root = mkdtempSync(join(tmpdir(), "veriq-c1-owner-"));
        const require = createRequire(import.meta.url);
        const ownerPath = fileURLToPath(new URL("./fixtures/controlled-child-owner.py", import.meta.url));
        let owner: ChildProcess | undefined;
        let exit: Promise<number | null> | undefined;
        try {
            writeFileSync(join(root, "living.mjs"), "process.send('ready');setTimeout(()=>process.exit(0),10000);");
            writeFileSync(
                join(root, "cli.mjs"),
                `import {fork} from 'node:child_process';
            const child=fork(${JSON.stringify(join(root, "living.mjs"))},[],{stdio:['ignore','ignore','ignore','ipc']});
            child.once('message',()=>{process.send({fixturePid:child.pid});process.exit(0);});`,
            );
            writeFileSync(
                join(root, "driver.mjs"),
                `import {spawn} from 'node:child_process';
            import {openSync,closeSync} from 'node:fs';
            import {trackObservedCli} from ${JSON.stringify(
                new URL("../src/execution/controlled-child.ts", import.meta.url).href,
            )};
            const binding=${JSON.stringify(binding)};
            const fd=openSync(${JSON.stringify(join(root, "journal"))},'wx+',0o600);
            const child=spawn(process.execPath,['--import',${JSON.stringify(preload)}` +
                    `,${JSON.stringify(join(root, "cli.mjs"))}],{
                env:{...process.env,VERIQ_CHILD_OBSERVER:JSON.stringify({...binding,fd:4})},stdio:['ignore','ignore'` +
                    `,'ignore','ipc',fd]});
            let fixturePid;
            child.once('message',value=>{fixturePid=value.fixturePid;});
            const observed=trackObservedCli(child,{journalFd:fd,expectedBinding:binding,timeoutMs:5000});
            try { const result=await observed.verifyFinal();const exit=await observed.exited;
                console.log(JSON.stringify({fixturePid,verified:result.ok,cliCode:exit.code}));
            } finally {if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await new Promise(re` +
                    `solve=>child.once('exit',resolve));}closeSync(fd);}`,
            );
            owner = spawn(
                "python3",
                [ownerPath, process.execPath, "--import", require.resolve("tsx"), join(root, "driver.mjs")],
                { stdio: ["ignore", "pipe", "pipe"] },
            );
            let output = "";
            let errors = "";
            requirePresent(owner.stdout).on("data", (bytes) => {
                output += bytes.toString();
            });
            requirePresent(owner.stderr).on("data", (bytes) => {
                errors += bytes.toString();
            });
            exit = new Promise((resolve, reject) => {
                requirePresent(owner).once("exit", resolve);
                requirePresent(owner).once("error", reject);
            });
            assert.equal(await exit, 0, errors);
            assert.deepEqual(JSON.parse(output), {
                cliCode: 73,
                verified: false,
                aliveAfterCliExit: true,
                reaped: true,
            });
        } finally {
            await exit;
            rmSync(root, { recursive: true, force: true });
        }
    },
);

/**
 * Cancellation after startup must wait for the real CLI to confirm over IPC that the body is
 * running before authorization and a normal exit are allowed; a missing dynamic interface, rejection
 * of a valid binding, or failure to verify the sealed journal all break this case's result.
 */
test("live cancellation authorizes after IPC readiness and is idempotent", async () => {
    await withCli(
        `process.on('message',()=>{process.disconnect();process.exitCode=130;});process.send('ready');`,
        async ({ child, fd }) => {
            const expected = { ...binding };
            const observed = trackObservedCli(child, { journalFd: fd, expectedBinding: expected });
            assert.equal(await new Promise((resolve) => child.once("message", resolve)), "ready");
            const final = observed.verifyFinal();
            expected.ownerGeneration = 99;
            const authorization = { ...binding };
            observed.authorizeCancellation(authorization);
            observed.authorizeCancellation({ ...binding });
            authorization.nonce = "b".repeat(64);
            child.send("finish");
            assert.deepEqual(await observed.exited, { kind: "exit", code: 130, signal: null });
            assert.deepEqual(await final, {
                ok: true,
                exitCode: 130,
                objects: [],
                coverage: "DIRECT_ASYNC_CHILDREN",
            });
        },
    );
});

/**
 * Each wrong field and hostile structure attempts authorization on an independent real CLI, which
 * then still exits normally with one hundred thirty to verify that a failed call did not elevate
 * permissions; exception getters also map only to a fixed rejection error.
 */
test("live cancellation rejects stale and malformed bindings without granting authority", async () => {
    const invalid: unknown[] = [
        null,
        [],
        {},
        { ...binding, extra: true },
        { ...binding, version: 2 },
        { ...binding, ownerGeneration: 8 },
        { ...binding, nonce: "b".repeat(64) },
        { ...binding, attemptId: "33333333-3333-3333-3333-333333333333" },
        { ...binding, commandSlot: "44444444-4444-4444-4444-444444444444" },
        {
            ...binding,
            get nonce() {
                throw new Error("fixture getter");
            },
        },
    ];
    let reads = 0;
    invalid.push({
        ...binding,
        get ownerGeneration() {
            return ++reads === 1 ? 7 : 8;
        },
    });
    for (const candidate of invalid) {
        await withCli(
            `process.on('message',()=>{process.disconnect();process.exitCode=130;});process.send('ready');`,
            async ({ child, fd }) => {
                const observed = trackObservedCli(child, {
                    journalFd: fd,
                    expectedBinding: binding,
                });
                assert.equal(await new Promise((resolve) => child.once("message", resolve)), "ready");
                assert.throws(() => observed.authorizeCancellation(candidate as ObserverBinding), {
                    message: "CONTROLLED_CHILD_CANCELLATION_REJECTED",
                });
                child.send("finish");
                assert.deepEqual(await observed.verifyFinal(), {
                    ok: false,
                    reason: "CLI_EXIT_REJECTED",
                });
            },
        );
    }
});

/**
 * Authorized cancellation changes only the admission condition for normal one hundred thirty and
 * cannot bypass a signal, a dedicated failure code, or a missing observation journal; likewise a
 * second authorization after the real exit must still be rejected, even if a valid authorization
 * already succeeded.
 */
test("live cancellation still rejects signals, observer failure and incomplete journal", async () => {
    for (const [body, marker] of [
        ["process.exitCode=73", undefined],
        ["process.kill(process.pid,'SIGTERM')", undefined],
        ["process.exitCode=130", null],
    ] as const) {
        await withCli(
            `process.on('message',()=>{process.disconnect();${body};});process.send('ready');`,
            async ({ child, fd }) => {
                const observed = trackObservedCli(child, {
                    journalFd: fd,
                    expectedBinding: binding,
                });
                assert.equal(await new Promise((resolve) => child.once("message", resolve)), "ready");
                observed.authorizeCancellation(binding);
                child.send("finish");
                assert.equal((await observed.verifyFinal()).ok, false);
                assert.throws(() => observed.authorizeCancellation(binding), {
                    message: "CONTROLLED_CHILD_CANCELLATION_REJECTED",
                });
            },
            marker === null ? { marker } : {},
        );
    }
});

/**
 * A prepended listener in real exit dispatch runs before the observer, when ChildProcess already
 * has exit fields but the internal finish has not run; both callback orders must reject late
 * authorization, preventing the gap before verification from laundering a cancellation code.
 */
test("live cancellation rejects both earlier and later actual exit callbacks", async () => {
    for (const earlier of [true, false]) {
        await withCli(
            `process.on('message',()=>{process.disconnect();process.exitCode=130;});process.send('ready');`,
            async ({ child, fd }) => {
                let observed: ReturnType<typeof trackObservedCli>;
                let rejection: unknown;
                const authorize = () => {
                    try {
                        observed.authorizeCancellation(binding);
                    } catch (error) {
                        rejection = error;
                    }
                };
                if (earlier) child.once("exit", authorize);
                observed = trackObservedCli(child, { journalFd: fd, expectedBinding: binding });
                if (!earlier) child.once("exit", authorize);
                assert.equal(await new Promise((resolve) => child.once("message", resolve)), "ready");
                child.send("finish");
                await observed.exited;
                assert.equal((rejection as Error)?.message, "CONTROLLED_CHILD_CANCELLATION_REJECTED");
                assert.deepEqual(await observed.verifyFinal(), {
                    ok: false,
                    reason: "CLI_EXIT_REJECTED",
                });
            },
        );
    }
});

/**
 * A real spawn failure and an observation timeout both close the authorization window, and after
 * a timeout the CLI stays alive over IPC with a readable descriptor; cleanup uses an independent real
 * exit promise, and observation failure itself cannot replace the owner waiting for exit.
 */
test("live cancellation rejects actual error and timeout while retaining borrowed fd", async () => {
    const child = spawn("/veriq-no-such-node-c2a1", [], { stdio: "ignore" });
    const observed = trackObservedCli(child, { journalFd: -1, expectedBinding: binding });
    assert.deepEqual(await observed.exited, { kind: "failure", reason: "CLI_ERROR" });
    assert.throws(() => observed.authorizeCancellation(binding), {
        message: "CONTROLLED_CHILD_CANCELLATION_REJECTED",
    });
    assert.deepEqual(await observed.verifyFinal(), { ok: false, reason: "CLI_ERROR" });
    await withCli(
        `process.on('message',value=>{if(value==='ping')process.send('alive');else{process.disconnect();process.exi` +
            `tCode=130;}});process.send('ready');`,
        async ({ child, fd, exit }) => {
            const ready = new Promise((resolve) => child.once("message", resolve));
            const observed = trackObservedCli(child, {
                journalFd: fd,
                expectedBinding: binding,
                timeoutMs: 100,
            });
            assert.equal(await ready, "ready");
            assert.deepEqual(await observed.exited, { kind: "failure", reason: "CLI_TIMEOUT" });
            assert.throws(() => observed.authorizeCancellation(binding), {
                message: "CONTROLLED_CHILD_CANCELLATION_REJECTED",
            });
            assert.equal(child.exitCode, null);
            assert.equal(child.signalCode, null);
            assert.doesNotThrow(() => readFileSync(fd));
            const alive = new Promise((resolve) => child.once("message", resolve));
            child.send("ping");
            assert.equal(await alive, "alive");
            child.send("finish");
            assert.equal(await exit, 130);
            assert.deepEqual(await observed.verifyFinal(), { ok: false, reason: "CLI_TIMEOUT" });
        },
    );
});

/**
 * Compatible startup authorization and expected identity are likewise part of the registration
 * snapshot, and later changes to options or turning an originally stale generation into the current
 * one cannot add permission; conversely, an already matched authorization is not lost because the
 * original object is damaged.
 */
test("live cancellation preserves legacy option snapshots", async () => {
    for (const accepted of [true, false]) {
        await withCli(
            `process.on('message',()=>{process.disconnect();process.exitCode=130;});process.send('ready');`,
            async ({ child, fd }) => {
                const expected = { ...binding };
                const authorization = { ...binding, ownerGeneration: accepted ? 7 : 8 };
                const options = {
                    journalFd: fd,
                    expectedBinding: expected,
                    authorizedCancellation: authorization,
                };
                const observed = trackObservedCli(child, options);
                assert.equal(await new Promise((resolve) => child.once("message", resolve)), "ready");
                expected.nonce = "b".repeat(64);
                authorization.ownerGeneration = accepted ? 8 : 7;
                options.authorizedCancellation = { ...binding };
                child.send("finish");
                assert.equal((await observed.verifyFinal()).ok, accepted);
            },
        );
    }
});

/**
 * The independent driver uses only native Node dynamic MJS import and clears inherited loader
 * environment, then personally holds the CLI with preload and the journal FD; actual exit of the
 * sealed object is the assertion target, and the mere existence of an export cannot replace runtime
 * evidence.
 */
test("native node imports shared MJS and verifies a real preloaded CLI", async () => {
    const root = mkdtempSync(join(tmpdir(), "veriq-c2a1-node-"));
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.VERIQ_CHILD_OBSERVER;
    try {
        const driver =
            `import assert from 'node:assert/strict';
            import {spawn} from 'node:child_process';
            import {openSync,closeSync} from 'node:fs';
            const {trackObservedCli}=await import` +
            `(${JSON.stringify(new URL("../src/execution/controlled-child.mjs", import.meta.url).href)});
            const binding=${JSON.stringify(binding)};
            const fd=openSync(${JSON.stringify(join(root, "journal"))},'wx+',0o600);
            const child=spawn(process.execPath,['--import',${JSON.stringify(preload)},'--input-type=module','-e',
                "import {spawn} from 'node:child_process';const child=spawn(process.execPath,['-e','process.exit(0)'` +
            `],{stdio:'ignore'});child.once('exit',()=>process.send('ready'));process.on('message',()=>{process.d` +
            `isconnect();process.exitCode=130;});"],
                {env:{...process.env,VERIQ_CHILD_OBSERVER:JSON.stringify({...binding,fd:4})},stdio:['ignore','ignore` +
            `','inherit','ipc',fd]});
            const exit=new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
            try {
                const observed=trackObservedCli(child,{journalFd:fd,expectedBinding:binding});
                assert.equal(await new Promise(resolve=>child.once('message',resolve)),'ready');
                observed.authorizeCancellation(binding);child.send('finish');
                const result=await observed.verifyFinal();
                assert.equal(result.ok,true);assert.equal(result.exitCode,130);assert.equal(result.objects.length,1);
                assert.equal(result.objects[0].exitCode,0);console.log(JSON.stringify(result));
            } finally {if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exit;closeSync(` +
            `fd);}`;
        const driverChild = spawn(process.execPath, ["--input-type=module", "-e", driver], {
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        let errors = "";
        driverChild.stdout.on("data", (bytes) => {
            output += bytes.toString();
        });
        driverChild.stderr.on("data", (bytes) => {
            errors += bytes.toString();
        });
        const code = await new Promise((resolve, reject) => {
            driverChild.once("exit", resolve);
            driverChild.once("error", reject);
        });
        assert.equal(code, 0, errors);
        assert.equal(JSON.parse(output).coverage, "DIRECT_ASYNC_CHILDREN");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
