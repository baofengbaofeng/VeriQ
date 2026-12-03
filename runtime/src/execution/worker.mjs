/**
 * This file is the Attempt business worker entry, keeping the START gate and the existing external strong supervision
 * on
 * Linux and Windows; the optional trusted control configuration additionally manages direct command logs but does not
 * open the Darwin entry or issue stop proof.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { extractCompiler } from "./archive.mjs";
import { createControlledCommandOwner } from "./controlled-command.mjs";
process.title = "veriq_runner";
const invocation = JSON.parse(await readFile(process.argv[2], "utf8"));
let owner;
let managementFailed = false;
let cancelled = false;
let disconnecting = false;
let active;
if (invocation.controlled !== undefined) {
    try {
        if (invocation.controlled.commandJournalFd !== 5 || invocation.controlled.cliJournalFd !== 4) throw new Error();
        owner = createControlledCommandOwner({ ...invocation.controlled, kind: invocation.kind });
    } catch {
        managementFailed = true;
    }
}

/**
 * A disconnect or uncaught exception must first set a sticky management fault and must not patch sealing on the
 * ordinary
 * finally path; the raw child object is still kept by active, and the final outer exit must also be actually observed
 * by
 * the parent Agent.
 */
function failManagement() {
    managementFailed = true;
    owner?.fail();
    process.exitCode = 73;
}
if (invocation.controlled !== undefined) {
    process.on("disconnect", () => {
        if (!disconnecting) failManagement();
    });
    process.on("uncaughtExceptionMonitor", failManagement);
}

/**
 * START and cancellation listeners are installed together so cancellation still closes admission before business
 * begins;
 * an ACK is sent only after the owner accepts the complete generation binding, and a wrong generation authorizes
 * nothing, sends no signal, and cannot change the business cancellation state.
 */
await new Promise((resolve) => {
    process.on("message", (message) => {
        if (message?.type === "START") resolve();
        if (message?.type === "CANCEL" && owner) {
            try {
                owner.requestStop(message.binding);
                cancelled = true;
                process.send?.({ type: "CANCEL_ACK", binding: invocation.controlled.commandBinding }, (error) => {
                    if (error) failManagement();
                });
            } catch {
                failManagement();
            }
        }
    });
    // The parent Agent must actually observe the same outer object that has START and cancellation listeners installed
    // before it can persistently register and return startup capability; this message does not mean any command has
    // exited, and a send failure keeps the management fault and cannot be recovered by a later business result.
    if (owner && !managementFailed)
        process.send?.(
            {
                type: "CONTROLLED_READY",
                binding: invocation.controlled.commandBinding,
                pid: process.pid,
            },
            (error) => {
                if (error) failManagement();
            },
        );
});

/**
 * The controlled path explicitly keeps two waiters, the management result and the actual exit; a timeout or error only
 * fails management and cannot release the original object's wait; a spawn error without an actual exit stays pending
 * for
 * a later Agent total-deadline isolation.
 */
async function command(role, args, timeout) {
    if (owner) {
        active = owner.start(role, {
            args,
            cwd: invocation.work,
            env: process.env,
            timeoutMs: timeout,
        });
        let result;
        try {
            result = await active.result;
        } catch {
            failManagement();
            await active.exited;
            throw new Error("CONTROLLED_COMMAND_MANAGEMENT_FAILED");
        }
        await active.exited;
        active = undefined;
        if (cancelled) throw new Error("WORKER_CANCELLED");
        if (role !== "cli" && (result.exitCode !== 0 || result.signal !== null))
            throw new Error("WORKER_COMMAND_FAILED");
        return result.exitCode;
    }
    return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, {
            cwd: invocation.work,
            env: process.env,
            stdio: "ignore",
        });
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("WORKER_COMMAND_TIMEOUT"));
        }, timeout);
        child.once("error", () => {
            clearTimeout(timer);
            reject(new Error("WORKER_COMMAND_FAILED"));
        });
        child.once("exit", (code) => {
            clearTimeout(timer);
            if (code === 0 || (role === "cli" && code === 1)) resolve(code);
            else reject(new Error("WORKER_COMMAND_FAILED"));
        });
    });
}
let stage = "INSTALL_FAILED";
try {
    if (managementFailed) throw new Error("CONTROLLED_COMMAND_MANAGEMENT_FAILED");
    if (cancelled) throw new Error("WORKER_CANCELLED");
    await command(
        "npm",
        [
            invocation.npmCli,
            "ci",
            "--offline",
            "--ignore-scripts",
            "--audit=false",
            "--fund=false",
            "--update-notifier=false",
            "--cache",
            join(invocation.tmp, "npm-cache"),
        ],
        45000,
    );
    stage = "COMPILER_EXTRACTION_FAILED";
    await mkdir(join(invocation.work, "engine/compiler"), { recursive: true });
    // The compile archive has already been matched against the fixed operations inventory item by item before
    // activation, so only that trusted member is extracted here and the existing compile bridge and result path are
    // kept, without adding a new loader or executable entry selectable by business input.
    await extractCompiler(join(invocation.work, "engine/compiler.tgz"), join(invocation.work, "engine/compiler"));
    if (cancelled) throw new Error("WORKER_CANCELLED");
    stage = "COMPILER_PROCESS_FAILED";
    await command(
        "compiler",
        ["--import", pathToFileURL(invocation.tsx).href, join(invocation.work, "compile-entry.mjs")],
        45000,
    );
    const result = JSON.parse(await readFile(join(invocation.work, "worker-result.json"), "utf8"));
    if (result.kind === "READY") {
        if (invocation.kind === "TEST") {
            stage = "PLAYWRIGHT_PROCESS_FAILED";
            process.exitCode = await command(
                "cli",
                [
                    join(invocation.work, "node_modules/@playwright/test/cli.js"),
                    "test",
                    "--config",
                    join(invocation.work, "playwright.config.mjs"),
                ],
                240000,
            );
        } else {
            const { cleanupFixture } = await import(
                pathToFileURL(join(invocation.work, "node_modules/@veriq/runner-sdk/src/index.js"))
            );
            const { contact } = await import(pathToFileURL(join(invocation.work, "provider.mjs")));
            const subject = JSON.parse(await readFile(join(invocation.work, "subject.json"), "utf8"));
            await cleanupFixture({
                fixture: subject.fixture,
                context: {
                    execution: subject,
                    signal: AbortSignal.timeout(30000),
                    credentials: {
                        resolve: (reference) => contact({ type: "credential", reference }),
                    },
                },
            });
            await writeFile(
                join(invocation.work, "worker-result.json"),
                JSON.stringify({
                    kind: "CLEANUP",
                    businessOutcome: "PASSED",
                    cleanupStatus: "SUCCEEDED",
                }),
                { mode: 0o600 },
            );
        }
    }
} catch {
    if (managementFailed) {
        await writeFile(
            join(invocation.work, "worker-failure.json"),
            JSON.stringify({ failureCode: "CONTROLLED_COMMAND_MANAGEMENT_FAILED" }),
            { mode: 0o600 },
        );
        process.exitCode = 73;
    } else if (cancelled) {
        process.exitCode = 130;
    } else {
        await writeFile(join(invocation.work, "worker-failure.json"), JSON.stringify({ failureCode: stage }), {
            mode: 0o600,
        });
        // A third-party call may write credentials into an exception or raw output; across the Worker boundary only the
        // stable English stage code selected here is saved, and the business report is still carried by the original
        // result file without copying exception messages or third-party logs.
        if (invocation.kind === "CLEANUP")
            await writeFile(
                join(invocation.work, "worker-result.json"),
                JSON.stringify({
                    kind: "CLEANUP",
                    businessOutcome: "ERROR",
                    cleanupStatus: "FAILED",
                }),
                { mode: 0o600 },
            );
        else process.exitCode = 1;
    }
} finally {
    if (owner && !managementFailed) {
        try {
            owner.seal();
        } catch {
            failManagement();
            await writeFile(
                join(invocation.work, "worker-failure.json"),
                JSON.stringify({ failureCode: "CONTROLLED_COMMAND_MANAGEMENT_FAILED" }),
                { mode: 0o600 },
            );
        }
    }
    disconnecting = true;
    if (process.connected) process.disconnect();
}
