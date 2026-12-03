/**
 * This file converts the local stop deadline from the monotonic clock times at which claim and heartbeat requests are
 * sent and received, deducting the complete round trip and reserving one second, and never compares against the device
 * wall clock (LeaseGrant).
 */

/**
 * The public interface LeaseGrant describes the lease window issued by the platform, with the fields serverTime,
 * leaseExpiresAt, and leaseDurationMs, intended only for local conversion (LeaseGrant).
 */
export interface LeaseGrant {
    serverTime: string;
    leaseExpiresAt: string;
    leaseDurationMs: number;
}

/**
 * The public function leaseDeadline converts the stop deadline from the monotonic times at which the request was sent
 * and the response arrived; invalid fields throw INVALID_LEASE and an exhausted budget throws LEASE_BUDGET_EXHAUSTED
 * (leaseDeadline).
 * An invalid duration, more than sixty seconds, or a budget already exhausted before the response arrives throws
 * INVALID_LEASE and LEASE_BUDGET_EXHAUSTED respectively.
 */
export function leaseDeadline(grant: LeaseGrant, requestStarted: number, responseReceived: number): number {
    const duration = Date.parse(grant.leaseExpiresAt) - Date.parse(grant.serverTime);
    if (
        !Number.isFinite(duration) ||
        duration <= 0 ||
        duration > 60000 ||
        !Number.isSafeInteger(grant.leaseDurationMs) ||
        grant.leaseDurationMs <= 0 ||
        grant.leaseDurationMs > 60000 ||
        !Number.isFinite(requestStarted) ||
        !Number.isFinite(responseReceived) ||
        requestStarted < 0 ||
        responseReceived < requestStarted
    )
        throw new Error("INVALID_LEASE");
    // Deduct the complete round trip starting at send time, so a delayed response also consumes lease budget. The
    // one-second reserve lets the supervisor finish stopping and draining before the server authorization ends.
    const deadline = requestStarted + Math.min(duration, grant.leaseDurationMs) - 1000;
    if (deadline <= responseReceived) throw new Error("LEASE_BUDGET_EXHAUSTED");
    return deadline;
}
