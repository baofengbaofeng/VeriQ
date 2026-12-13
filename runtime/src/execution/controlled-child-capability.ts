import { requirePresent } from "@veriq/contracts/required";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trackObservedCli } from "./controlled-child.ts";
import type { ObserverBinding } from "./controlled-child-protocol.mjs";

/**
 * The capability probe must execute the caller-specified release Node rather than only matching version text, and all
 * temporary regular files are created independently under a caller-allowed directory; after failure it still holds real
 * handles for cleanup and does not change doctor or platform ready.
 */
export interface ControlledChildCapabilityOptions {
    nodeExecutable: string;
    temporaryDirectory: string;
    timeoutMs?: number;
    /**
     * The installation path is provided by the trusted factory after complete inventory verification, and a source host
     * still uses the fixed preload adjacent to the module; this option only locates the same observer source and does
     * not
     * allow business input to replace the observation protocol or disable the probe failure gate.
     */
    preloadPath?: string;
}

/**
 * A successful result only means this specific Node actually passed the public channel, fork inheritance, and
 * synchronous exit gate probes; it is not macOS real-machine certification or stop proof; failure reports only a fixed
 * English reason without dumping raw errors or the execution environment.
 */
export type ControlledChildCapability =
    | { supported: true; nodeVersion: string; coverage: "DIRECT_ASYNC_CHILDREN" }
    | { supported: false; reason: string };

/**
 * The self-check confirms in a native --import CLI that the construction callback precedes the spawn return and
 * receives
 * the same-object exit, then uses a real fork to check passive inheritance and the no-log descriptor, and finally
 * separately confirms that a post-seal construction still exits synchronously with seventy-three even when the FD is
 * closed.
 */
export async function runControlledChildCapability(
    options: ControlledChildCapabilityOptions,
): Promise<ControlledChildCapability> {
    if (process.platform === "win32" || typeof process.getuid !== "function")
        return { supported: false, reason: "UNIX_FD_UNSUPPORTED" };
    const root = mkdtempSync(join(options.temporaryDirectory, "veriq-child-capability-"));
    const preload = options.preloadPath ?? fileURLToPath(new URL("./controlled-child-preload.mjs", import.meta.url));
    const binding: ObserverBinding = {
        version: 1,
        attemptId: randomUUID(),
        commandSlot: randomUUID(),
        ownerGeneration: 1,
        nonce: randomBytes(32).toString("hex"),
    };
    const timeoutMs = options.timeoutMs ?? 10000;
    let child: ChildProcess | undefined;
    let waited: Promise<void> | undefined;
    let fd: number | undefined;
    try {
        const forkFixture = join(root, "fork.mjs");
        writeFileSync(
            forkFixture,
            `import {fstatSync} from 'node:fs';
            let inherited = false;
            for (let fd = 4; fd < 128; fd++) {
                try { const stat = fstatSync(fd); if (String(stat.dev) === process.env.JDEV && String(stat.ino) === ` +
                `process.env.JINO) inherited = true; } catch {}
            }
            process.send({passive:process.env.VERIQ_CHILD_OBSERVER === undefined, inherited, imported:process.execAr` +
                `gv.includes('--import')});
            process.disconnect();`,
        );
        const fixture = join(root, "probe.mjs");
        writeFileSync(
            fixture,
            `import {fork} from 'node:child_process';
            import {channel} from 'node:diagnostics_channel';
            import {fstatSync,fsyncSync,readSync} from 'node:fs';
            const stat = fstatSync(4);
            const read = () => {const bytes=Buffer.alloc(fstatSync(4).size);readSync(4,bytes,0,bytes.length,0);retur` +
                `n bytes.toString();};
            let constructed;
            let intent = false;
            let spawned = false;
            channel('child_process').subscribe(({process:object})=>{constructed=object; intent=read().includes('"typ` +
                `e":"INTENT"');});
            const child = fork(${JSON.stringify(forkFixture)}, [], {env:{...process.env,JDEV:String(stat.dev),JINO:S` +
                `tring(stat.ino)}});
            const same = child === constructed;
            let inheritance;
            child.once('spawn',()=>{spawned=true;});
            child.once('message',value=>{inheritance=value;});
            child.once('exit',(code,signal)=>{
                fsyncSync(4);
                process.send({same,intent,spawned,exited:code===0&&signal===null&&read().includes('"type":"EXITED"')` +
                `,inheritance,nodeVersion:process.version});
                process.disconnect();
            });`,
        );
        let facts: unknown;
        for (const late of [false, true]) {
            fd = openSync(join(root, late ? "late-journal" : "probe-journal"), "wx+", 0o600);
            if (late)
                writeFileSync(
                    fixture,
                    `import {spawn} from 'node:child_process'; import {closeSync} from 'node:fs';
                process.on('exit',()=>{closeSync(4);spawn(process.execPath,['-e','process.exit(0)']);});`,
                );
            const env = {
                ...process.env,
                VERIQ_CHILD_OBSERVER: JSON.stringify({ ...binding, fd: 4 }),
            };
            child = spawn(options.nodeExecutable, ["--import", preload, fixture], {
                env,
                stdio: ["ignore", "ignore", "ignore", "ipc", fd],
            });
            waited = new Promise((resolve) => {
                requirePresent(child).once("exit", () => resolve());
                requirePresent(child).once("error", () => resolve());
            });
            child.on("message", (value) => {
                facts = value;
            });
            const observed = trackObservedCli(child, {
                journalFd: fd,
                expectedBinding: binding,
                timeoutMs,
            });
            const exit = await observed.exited;
            if (late) {
                if (exit.kind !== "exit" || exit.code !== 73 || exit.signal !== null)
                    return { supported: false, reason: "LATE_SPAWN_GATE_UNSUPPORTED" };
            } else {
                const result = await observed.verifyFinal();
                if (!result.ok || result.exitCode !== 0 || result.objects.length !== 1)
                    return { supported: false, reason: "CHILD_OBSERVATION_UNSUPPORTED" };
            }
            await waited;
            closeSync(fd);
            fd = undefined;
            child = undefined;
        }
        const actual = facts as
            | {
                  same?: unknown;
                  intent?: unknown;
                  spawned?: unknown;
                  exited?: unknown;
                  nodeVersion?: unknown;
                  inheritance?: { passive?: unknown; inherited?: unknown; imported?: unknown };
              }
            | undefined;
        if (
            actual?.same !== true ||
            actual.intent !== true ||
            actual.spawned !== true ||
            actual.exited !== true ||
            actual.inheritance?.passive !== true ||
            actual.inheritance.inherited !== false ||
            actual.inheritance.imported !== true ||
            typeof actual.nodeVersion !== "string"
        )
            return { supported: false, reason: "CONSTRUCTOR_FORK_CAPABILITY_UNSUPPORTED" };
        return {
            supported: true,
            nodeVersion: actual.nodeVersion,
            coverage: "DIRECT_ASYNC_CHILDREN",
        };
    } catch {
        return { supported: false, reason: "CAPABILITY_PROBE_FAILED" };
    } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await waited;
        if (fd !== undefined) closeSync(fd);
        rmSync(root, { recursive: true, force: true });
    }
}
