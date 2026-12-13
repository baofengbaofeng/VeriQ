/**
 * Ownership negative cases share a real renamed Node and the native guardian fixture, and each Attempt keeps its
 * own unmodified log; whether a business assertion or a partial startup fails, cleanup must obtain the actual
 * drain receipt, and an unknown state may only retain evidence and must not delete the directory.
 */
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ProcessSupervisor } from "../../src/execution/processes.ts";

/**
 * The test applies the existing five-second limit only to the cleanup wait, and a timeout must be retained as an
 * unknown resource state rather than faked as a successful stop; the timer is always released after the operation
 * ends, while the actual stop is still performed by the supervisor verifying identity, requesting the guardian,
 * and reading the real drain proof.
 */
async function bounded<T>(operation: () => Promise<T>): Promise<T> {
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
 * A scenario may only rewrite the test log of the specified Attempt or observe its real work progress, and the
 * fixture separately holds original bytes that the scenario cannot overwrite; the role executable comes from the
 * current fixed Node, and all stop operations still go through the formal supervisor rather than a test substitute.
 */
export interface WindowsOwnershipScenario {
    processes: ProcessSupervisor;
    role: string;
    journals: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
    /**
     * Log rewriting always starts from that Attempt's original data, replaces only the fields specified by the current
     * negative case, and preserves the original file's DACL; the fixture's independent original bytes do not change
     * with this operation and are used later to re-verify the real identity and perform a legitimate drain.
     */
    replaceJournal(id: string, changes: Record<string, unknown>): Promise<void>;
    /**
     * The new challenge is sent to the specified business process only after the stop is rejected, and each process
     * must keep processing and advance through twenty-five real iterations; all observations are reported together
     * after they complete in parallel, so a first assertion failure does not hide that another Attempt was mistakenly
     * stopped.
     */
    requireProgress(ids: string[]): Promise<void>;
}

/**
 * The fixture is used only in real Windows native tests and records the Attempt to clean up before startup, covering
 * failures in the middle of READY or the business handshake; each cleanup restores the exact log and retains the
 * original failure and drain error, and no uncertain state may become a successful cleanup.
 */
export async function withWindowsOwnership(
    context: TestContext,
    ids: string[],
    exercise: (scenario: WindowsOwnershipScenario) => Promise<void>,
): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "veriq ownership cases 中文 "));
    const role = join(root, "veriq_runner.exe");
    const processes = new ProcessSupervisor(join(root, "processes"));
    const authentic = new Map<string, string>();
    const journals = new Map<string, Readonly<Record<string, unknown>>>();
    const attempted: string[] = [];
    const failures: unknown[] = [];
    const journalPath = (id: string) => join(root, "processes", `${id}.process.json`);
    const challengePath = (id: string) => join(root, `${id}.challenge`);
    const progressPath = (id: string) => join(root, `${id}.progress.json`);
    try {
        await copyFile(process.execPath, role);
        for (const id of ids) {
            await writeFile(challengePath(id), "initial");
            const script =
                `const fs=require('node:fs');let sequence=0;setInterval(()=>{const challenge=fs.readFile` +
                `Sync(${JSON.stringify(challengePath(id))},'utf8');fs.writeFileSync(` +
                `${JSON.stringify(progressPath(id))}` +
                `,JSON.stringify({challenge,sequence:++sequence}));},20);console.log('READY');`;
            attempted.push(id);
            const owned = await processes.start(id, {
                executable: role,
                args: ["-e", script],
                cwd: root,
                env: { SystemRoot: requirePresent(process.env.SystemRoot) },
            });
            const bytes = await readFile(journalPath(id), "utf8");
            authentic.set(id, bytes);
            journals.set(id, Object.freeze(JSON.parse(bytes)));
            assert.equal(await owned.firstLine(), "READY");
        }
        await exercise({
            processes,
            role,
            journals,
            async replaceJournal(id, changes) {
                assert(authentic.has(id), "Only this fixture's recorded Attempt may be changed");
                await writeFile(journalPath(id), JSON.stringify({ ...journals.get(id), ...changes }));
            },
            async requireProgress(observedIds) {
                const results = await Promise.allSettled(
                    observedIds.map(async (id) => {
                        assert(authentic.has(id), "Progress must belong to this fixture's Attempt");
                        const challenge = randomUUID();
                        await writeFile(challengePath(id), challenge);
                        let firstSequence: number | undefined;
                        let lastSequence = 0;
                        const deadline = performance.now() + 2000;
                        while (performance.now() < deadline) {
                            let progress: { challenge: string; sequence: number } | undefined;
                            try {
                                progress = JSON.parse(await readFile(progressPath(id), "utf8"));
                            } catch (error) {
                                if (
                                    !(error instanceof SyntaxError) &&
                                    (error as NodeJS.ErrnoException).code !== "ENOENT"
                                )
                                    throw error;
                            }
                            if (progress?.challenge === challenge) {
                                firstSequence ??= progress.sequence;
                                lastSequence = progress.sequence;
                                if (lastSequence - firstSequence >= 25) break;
                            }
                            await delay(10);
                        }
                        context.diagnostic(
                            `Ownership worker progress: ${JSON.stringify({ id, firstSequence, lastSequence })}`,
                        );
                        assert(
                            firstSequence !== undefined && lastSequence - firstSequence >= 25,
                            `${id}: denied ownership must preserve sustained fresh worker progress`,
                        );
                    }),
                );
                const rejected = results.filter((result) => result.status === "rejected");
                if (rejected.length)
                    throw new AggregateError(
                        rejected.map((result) => result.reason),
                        "Ownership worker progress failed",
                    );
            },
        });
    } catch (error) {
        failures.push(error);
    } finally {
        for (const id of attempted) {
            try {
                const bytes = authentic.get(id);
                if (bytes) await writeFile(journalPath(id), bytes);
                const receipt = await bounded(() => processes.terminateAttempt(id, "OWNERSHIP_SCENARIO_FINALLY"));
                context.diagnostic(`Ownership cleanup: ${JSON.stringify(receipt)}`);
                assert.equal(receipt.processStopped, true, `${id}: unproved cleanup: ${receipt.reason}`);
                const proof = JSON.parse(await readFile(join(root, "processes", `${id}.drained.json`), "utf8"));
                const original = journals.get(id);
                assert.equal(proof.state, "DRAINED");
                if (original) {
                    assert.equal(proof.nonce, original.nonce);
                    assert.equal(proof.sid, original.sid);
                    assert.equal(proof.workerPid, original.pid);
                    assert.equal(proof.guardianPid, original.guardianPid);
                    assert.equal(proof.workerStartTime, original.startTime);
                    assert.equal(proof.guardianStartTime, original.guardianStartTime);
                }
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length) context.diagnostic(`Ownership scenario evidence retained: ${root}`);
        else {
            try {
                await bounded(() => rm(root, { recursive: true, force: true }));
            } catch (error) {
                failures.push(error);
                context.diagnostic(`Ownership scenario removal failed; retain remaining evidence: ${root}`);
            }
        }
    }
    if (failures.length)
        throw new AggregateError(failures, "Windows ownership scenario failed", {
            cause: failures[0],
        });
}
