/**
 * This file implements the Attempt lease watchdog: the local deadline timer can trigger a stop before the HTTP queue
 * fires, while the heartbeat renews the lease and handles cancelRequested and connection loss.
 */
import { leaseDeadline } from "./lease.ts";
import type { PlatformComponents } from "@veriq/contracts";
import type { AgentClient, Claim } from "./transport.ts";
/**
 * The public class Heartbeat watches the Attempt lease with a local monotonic deadline and triggers a stop request
 * without waiting for the HTTP queue or a heartbeat response. It renews every ten seconds and handles cancelRequested;
 * a lost control connection maps to CONTROL_CONNECTION_LOST.
 */
export class Heartbeat {
    private timer?: ReturnType<typeof setTimeout>;
    private watch?: ReturnType<typeof setTimeout>;
    private done = false;
    private phase: "LEASED" | "RUNNING" = "LEASED";
    private deadline: number;
    constructor(
        private client: AgentClient,
        private claim: Claim,
        sent: number,
        received: number,
        private stop: (reason: string) => void,
    ) {
        this.deadline = leaseDeadline({ ...claim, leaseExpiresAt: claim.expiresAt }, sent, received);
    }
    /**
     * The public method start arms the local lease watchdog and schedules the first heartbeat; when the deadline
     * arrives it calls the stop callback injected at construction time (start) (start).
     */
    start() {
        this.arm();
        this.timer = setTimeout(() => void this.beat(), 10000);
    }
    private arm() {
        clearTimeout(this.watch);
        this.watch = setTimeout(() => this.stop("LEASE_LOST"), Math.max(0, this.deadline - performance.now()));
    }
    private async beat() {
        if (this.done) return;
        const sent = performance.now();
        try {
            const grant = await this.client.request<PlatformComponents["schemas"]["HeartbeatDTO"]>(
                `/api/v1/runtime/attempts/${this.claim.attemptId}/heartbeat`,
                "POST",
                {
                    leaseToken: this.claim.leaseToken,
                    fencingToken: this.claim.fencingToken,
                    progress: { phase: this.phase },
                },
            );
            if (this.done) return;
            // Cancellation does not extend the current execution lease; page cleanup continues short-interval re-checks
            // only after the platform explicitly authorizes it, and stops immediately when authorization is lost.
            if (grant.cancelRequested) {
                if (grant.pageCleanupAllowed === true) {
                    this.deadline = Math.min(this.deadline, leaseDeadline(grant, sent, performance.now()));
                    this.arm();
                    this.stop("USER_CANCELLED_WITH_CLEANUP");
                    this.timer = setTimeout(() => void this.beat(), 1000);
                } else this.stop("USER_CANCELLED");
                return;
            }
            this.deadline = leaseDeadline(grant, sent, performance.now());
            this.arm();
            this.timer = setTimeout(() => void this.beat(), Math.max(0, 10000 - (performance.now() - sent)));
        } catch {
            if (!this.done) this.stop("CONTROL_CONNECTION_LOST");
        }
    }
    /**
     * The public method activated switches the progress phase from LEASED to RUNNING, and subsequent heartbeats report
     * real execution progress to the platform (activated).
     */
    activated() {
        this.phase = "RUNNING";
    }
    /**
     * The public method close marks completion and clears the heartbeat and watchdog timers, preventing lease renewal
     * requests from being sent to the platform after a stop; the exported symbol close is labeled for retrieval.
     */
    close() {
        this.done = true;
        clearTimeout(this.timer);
        clearTimeout(this.watch);
    }
    /**
     * The public method remaining returns the milliseconds left until the local stop deadline, letting the supervisor
     * decide whether to continue dispatching within the action budget (remaining).
     */
    remaining() {
        return Math.max(0, this.deadline - performance.now());
    }
}
