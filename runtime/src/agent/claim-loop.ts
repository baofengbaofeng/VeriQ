/**
 * This file implements the Agent claim loop: persist the claim request locally, quarantine undrained processes after
 * recovery, and run each Attempt serially within the lease budget.
 */
import { RuntimeError } from "./enrollment.ts";
import { withDiagnosticContext } from "../diagnostics/log.ts";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { mkdir } from "node:fs/promises";
import { clearPending, preserveForeignRequest, publishPending, readPending } from "./pending-claim.ts";
import timers from "node:timers/promises";
import type { PlatformComponents } from "@veriq/contracts";
import type { AgentClient, Claim } from "./transport.ts";
import type { ExecutionSupervisor } from "../execution/supervisor.ts";
import type { StoragePauseReason } from "../execution/storage-admission.ts";
import type { DataCleanup } from "../execution/storage.ts";

type S = PlatformComponents["schemas"];
const pollIntervalMs = 10_000;
const maxClaimBackoffMs = 60_000;

/**
 * The claim state reflects only the current disk pause and the locally known scratch verification items for the
 * existing control UI to read; it carries no task identifier, path, or native error.
 */
export interface ClaimLoopState {
    pausedReason?: StoragePauseReason;
    scratchCleanupPending?: boolean;
}

/**
 * Projects only unverified ownership or stop facts; a deliberately retained private report still has its own
 * disposition class and is not grounds for requiring report reclamation.
 */
function cleanupPending(value: DataCleanup | undefined): boolean {
    return value === "OWNERSHIP_UNCONFIRMED" || value === "STOP_UNCONFIRMED";
}

/**
 * Cancels only the claim's wait on the read-only capacity probe, so the underlying filesystem query may return later;
 * every listener is released per call, and a late result has no state-publishing entry point.
 */
async function waitForStorageAdmission(supervisor: ExecutionSupervisor, signal: AbortSignal) {
    let notifyStop!: () => void;
    const stopped = new Promise<undefined>((resolve) => {
        notifyStop = () => resolve(undefined);
    });
    const subscription = addAbortListener(signal, notifyStop);
    try {
        return await Promise.race([supervisor.checkStorageAdmission(), stopped]);
    } finally {
        subscription[Symbol.dispose]();
    }
}

/**
 * The public function claimLoop idempotently claims platform tasks within the lease budget; on crash recovery it first
 * quarantines unknown processes and then runs a whole Attempt serially. The platform exclusively creates retries of an
 * Attempt; if the stop proof fails it throws PROCESS_QUARANTINED and forbids further claims.
 */
export async function claimLoop(options: {
    client: AgentClient;
    supervisor: ExecutionSupervisor;
    root: string;
    runnerId: string;
    capabilities: S["RuntimeCapabilitiesV1"];
    signal: AbortSignal;
    once?: boolean;
    onStateChange?: (state: Readonly<ClaimLoopState>) => void;
}) {
    const { client, supervisor, signal } = options;
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    let state: ClaimLoopState = {};
    const publish = (
        pausedReason: StoragePauseReason | undefined,
        scratchCleanupPending = !!state.scratchCleanupPending,
    ) => {
        if (pausedReason === state.pausedReason && scratchCleanupPending === !!state.scratchCleanupPending) return;
        state = {
            ...(pausedReason ? { pausedReason } : {}),
            ...(scratchCleanupPending ? { scratchCleanupPending } : {}),
        };
        options.onStateChange?.(state);
    };
    const waitForPoll = (delay = pollIntervalMs) =>
        timers.setTimeout(delay, undefined, { signal }).catch((error) => {
            if (!signal.aborted) throw error;
        });
    const recovered = await withDiagnosticContext(() =>
        supervisor.recover((value) => {
            if (cleanupPending(value)) publish(undefined, true);
        }, options.runnerId),
    );
    // When the recovery receipt still reports a non-stopped process, isolate local capacity and refuse further claims,
    // so unknown execution and a new task do not occupy the device at the same time.
    if (recovered.some((r) => !r.processStopped)) throw new Error("PROCESS_QUARANTINED");
    let checkRecoveredRequest = true;
    let claimBackoffMs = pollIntervalMs;
    try {
        while (!signal.aborted) {
            const pausedReason = await waitForStorageAdmission(supervisor, signal);
            if (signal.aborted) break;
            publish(pausedReason);
            if (pausedReason) {
                if (options.once) throw new Error(pausedReason);
                await waitForPoll();
                continue;
            }
            const result = await withDiagnosticContext(async () => {
                let request = await readPending(options.root);
                if (request && request.runnerId !== options.runnerId) {
                    await preserveForeignRequest(options.root, request);
                    request = undefined;
                }
                const pendingId = request?.clientRequestId;
                if (pendingId && checkRecoveredRequest && recovered.some((r) => r.claimRequestId === pendingId)) {
                    await clearPending(options.root);
                    request = undefined;
                }
                checkRecoveredRequest = false;
                if (!request) {
                    request = {
                        runnerId: options.runnerId,
                        clientRequestId: randomUUID(),
                        capabilities: options.capabilities,
                        availableSlots: 1,
                    };
                    await publishPending(options.root, request);
                }
                const requestStarted = performance.now();
                let claim: Claim | undefined;
                try {
                    claim = await client.request<Claim | undefined>(
                        "/api/v1/runtime/jobs/claim",
                        "POST",
                        request,
                        signal,
                    );
                } catch (error) {
                    // When empty receipts reach the limit no task has been assigned yet; the resident claim backs off
                    // and replays the persistent request, while a single run returns the error to the caller.
                    if (
                        !options.once &&
                        error instanceof RuntimeError &&
                        error.status === 429 &&
                        error.code === "CLAIM_RECEIPT_LIMIT"
                    )
                        return "receipt-limit";
                    if (
                        !(error instanceof RuntimeError) ||
                        error.status !== 409 ||
                        error.code !== "UNACTIVATED_CLAIM_CLOSED" ||
                        error.clientRequestId !== request.clientRequestId.toLowerCase()
                    )
                        throw error;
                    await clearPending(options.root);
                    return "closed";
                }
                const responseReceived = performance.now();
                if (claim) {
                    const result = await supervisor.runAttempt(
                        {
                            claim,
                            runnerId: options.runnerId,
                            requestStarted,
                            responseReceived,
                            claimRequestId: request.clientRequestId,
                        },
                        signal,
                    );
                    if (cleanupPending(result.dataCleanup)) publish(undefined, true);
                    if (!result.stop.processStopped) throw new Error("PROCESS_QUARANTINED");
                    if (!result.completion) throw new Error(result.stop.reason);
                }
                await clearPending(options.root);
                if (claim) await supervisor.archiveCompleted(claim);
                return claim ? "claimed" : "empty";
            });
            if (result === "receipt-limit") {
                await waitForPoll(claimBackoffMs);
                claimBackoffMs = Math.min(claimBackoffMs * 2, maxClaimBackoffMs);
                continue;
            }
            claimBackoffMs = pollIntervalMs;
            if (result === "closed") continue;
            if (options.once) return;
            // After an empty claim the loop first waits ten seconds; pure empty polling produces at most eight thousand
            // six hundred forty empty receipts every twenty-four hours, below the ten-thousand limit.
            if (result === "empty") await waitForPoll();
        }
    } finally {
        publish(undefined);
    }
}
