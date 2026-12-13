/**
 * The explicit thread-construction faults respectively check release of the actual first-instance pipe and of the TSFN
 * reference to the event loop, so one failure does not hide the other resource fact; the test launches only an
 * independent owned Agent role process, and fault injection is not natural Windows resource exhaustion or production
 * build behavior.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "win32", "Native constructor fault tests require Windows");
const fault = fileURLToPath(new URL("../../build/native-tests/veriq_constructor_fault.node", import.meta.url));
const product = fileURLToPath(new URL("../../build/Release/veriq_native.node", import.meta.url));

/**
 * Both independent scenarios require capturing the exact injection marker and exiting naturally, and the
 * first-instance scenario must also immediately rebind the same endpoint without a forced GC; execFile's existing
 * five-second protection only cleans up that owned child process, and a timeout or forced termination still fails the
 * test.
 */
for (const scenario of [
    { name: "Windows failed pipe constructor releases its first instance before GC", rebind: true },
    {
        name: "Windows failed pipe constructor releases its TSFN and permits normal host exit",
        rebind: false,
    },
]) {
    test(scenario.name, async (context) => {
        const root = await mkdtemp(join(tmpdir(), "veriq constructor 中文 "));
        const role = join(root, "veriq_agent.exe");
        const path = "\\\\.\\pipe\\veriq-constructor-" + randomUUID();
        const failures: unknown[] = [];
        let child: ChildProcess | undefined;
        let closed = false;
        try {
            await copyFile(process.execPath, role);
            const script =
                `const assert=require('node:assert/strict');const fault=require(${JSON.stringify(fault)}` +
                `);try{new fault.PrivatePipeServer(${JSON.stringify(path)}` +
                `,()=>{});throw new Error('FAULT_NOT_REACHED');}catch(error){assert.match(error.message,/^NATIVE_TE` +
                `ST_THREAD_CREATION_FAILURE/);console.log('THREAD_CONSTRUCTION_FAULT_OBSERVED');}` +
                `${
                    scenario.rebind
                        ? `const product=require(${JSON.stringify(product)}` +
                          `);const server=new product.PrivatePipeServer(` +
                          `${JSON.stringify(path)}` +
                          `,()=>{});server.close();console.log('ENDPOINT_REBOUND` +
                          `_AND_CLOSED');`
                        : ""
                }console.log('SCRIPT_COMPLETED');`;
            const operation = promisify(execFile)(role, ["-e", script], {
                cwd: root,
                env: { SystemRoot: requirePresent(process.env.SystemRoot) },
                timeout: 5000,
                maxBuffer: 65536,
                windowsHide: true,
            });
            child = operation.child;
            child.once("close", (code, signal) => {
                closed = true;
                context.diagnostic(`Constructor host closed: ${JSON.stringify({ code, signal })}`);
            });
            const { stdout, stderr } = await operation;
            assert.equal(stderr, "");
            assert.deepEqual(
                stdout.trim().split(/\r?\n/),
                scenario.rebind
                    ? ["THREAD_CONSTRUCTION_FAULT_OBSERVED", "ENDPOINT_REBOUND_AND_CLOSED", "SCRIPT_COMPLETED"]
                    : ["THREAD_CONSTRUCTION_FAULT_OBSERVED", "SCRIPT_COMPLETED"],
            );
            assert.equal(child.exitCode, 0);
            assert.equal(child.signalCode, null);
        } catch (error) {
            const observed = error as Error & {
                code?: unknown;
                signal?: unknown;
                killed?: boolean;
                stdout?: string;
                stderr?: string;
            };
            context.diagnostic(
                `Constructor fault result: ` +
                    `${JSON.stringify({
                        code: observed.code,
                        signal: observed.signal,
                        killed: observed.killed,
                        stdout: observed.stdout,
                        stderr: observed.stderr,
                    })}`,
            );
            failures.push(error);
        } finally {
            if (child?.pid && !closed) failures.push(new Error("CONSTRUCTOR_HOST_EXIT_UNPROVED"));
            if (failures.length) context.diagnostic(`Constructor fault evidence retained: ${root}`);
            else {
                try {
                    /**
                     * After the owned host has independently been shown to exit naturally and pass all resource
                     * assertions, the filesystem may still briefly refuse to delete the role image; only the bounded
                     * cleanup retry documented by Node handles deletion states such as EBUSY, without extending the
                     * product close budget or treating the retry as process-exit evidence.
                     */
                    await rm(root, {
                        recursive: true,
                        force: true,
                        maxRetries: 3,
                        retryDelay: 100,
                    });
                } catch (error) {
                    failures.push(error);
                    context.diagnostic(`Constructor profile removal failed: ${root}`);
                }
            }
        }
        if (failures.length)
            throw new AggregateError(failures, "Windows constructor resource lifetime failed", {
                cause: failures[0],
            });
    });
}
