/**
 * This file implements Attempt event buffering and reporting: it attaches lease/fencing tokens to batched POSTs and
 * translates SDK facts into ExecutionEvent.
 */

import { requirePresent } from "@veriq/contracts/required";
import { validateSchema, type ExecutionEventV1 } from "@veriq/contracts";
import type { LiveStepEvent, CaseResult } from "@veriq/runner-sdk";
import type { AgentClient, Claim } from "../agent/transport.ts";
/**
 * The public type Fact describes an execution fact not yet numbered, with an event type, optional
 * stepId/assertionId, and
 * a payload before it is written into an ExecutionEvent.
 */
export type Fact = {
    type: ExecutionEventV1["type"];
    stepId?: string;
    assertionId?: string;
    payload: unknown;
};
/**
 * The public class EventBuffer caches events by sequence number; flush verifies the control plane's acceptedThrough,
 * and
 * fails when the buffer count or bytes exceed the limit.
 */
export class EventBuffer {
    private queue: ExecutionEventV1[] = [];
    private bytes = 0;
    private sequence = 0;
    private flushing: Promise<void> | undefined;
    constructor(
        private claim: Claim,
        private client: AgentClient,
        private limit = 4 * 1024 * 1024,
    ) {}
    /**
     * The public method append wraps a Fact into the next sequence ExecutionEvent; after the schema passes it counts
     * toward the buffer, and an over-limit count or bytes throws immediately.
     */
    append(fact: Fact) {
        const event = executionEvent(this.claim.attemptId, this.sequence + 1, fact);
        const size = Buffer.byteLength(JSON.stringify(event));
        if (this.bytes + size > this.limit || this.queue.length >= 10000) throw new Error("EVENT_BUFFER_FULL");
        this.queue.push(event);
        this.bytes += size;
        this.sequence++;
    }
    /**
     * The public method sdk turns a LiveStepEvent or a cleanup/case-finished notification into a Fact and hands it to
     * append for the numbered report buffer.
     */
    async sdk(event: SdkEvent) {
        this.append(sdkFact(event));
    }
    /**
     * The public method flush sends at most one hundred events each time and verifies that acceptedThrough falls
     * between
     * this batch's last sequence and the local total sequence, preventing event reordering.
     */
    flush(): Promise<void> {
        if (this.flushing) return this.flushing;
        this.flushing = (async () => {
            while (this.queue.length) {
                const events = this.queue.slice(0, 100);
                const reply = await this.client.request<{
                    acceptedThrough: number;
                }>(`/api/v1/runtime/attempts/${this.claim.attemptId}/events`, "POST", {
                    leaseToken: this.claim.leaseToken,
                    fencingToken: this.claim.fencingToken,
                    events,
                });
                if (
                    reply.acceptedThrough < requirePresent(events[events.length - 1]).sequence ||
                    reply.acceptedThrough > this.sequence
                )
                    throw new Error("INVALID_EVENT_ACK");
                this.queue.splice(0, events.length);
                this.bytes -= events.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)), 0);
            }
        })().finally(() => {
            this.flushing = undefined;
        });
        return this.flushing;
    }
    get lastSequence() {
        return this.sequence;
    }
}

/**
 * The public type SdkEvent unites step live events, cleanup results, and case-finished notifications for
 * EventBuffer.sdk
 * to map into platform Facts.
 */
export type SdkEvent =
    | LiveStepEvent
    | {
          type: "CLEANUP_RESULT";
          cleanupStatus: CaseResult["cleanupStatus"];
          errorCode?: string;
      }
    | {
          type: "CASE_FINISHED";
          result: CaseResult;
      };
/**
 * The public function executionEvent assembles an ExecutionEventV1 with a sequence number and timestamp, and rejects
 * entry into the buffer if the schema check fails.
 */
export function executionEvent(attemptId: string, sequence: number, fact: Fact): ExecutionEventV1 {
    const event = {
        schemaVersion: "1.0",
        attemptId,
        sequence,
        timestamp: new Date().toISOString(),
        ...fact,
    } as ExecutionEventV1;
    if (validateSchema("ExecutionEventV1", event).length) throw new Error("INVALID_EXECUTION_EVENT");
    return event;
}
/**
 * The public function sdkFact translates an SDK event into a platform Fact, preserves step/assertion identifiers, and
 * maps CASE_FINISHED to ATTEMPT_FINISHED.
 */
export function sdkFact(event: SdkEvent): Fact {
    switch (event.type) {
        case "STEP_STARTED":
            return { type: event.type, stepId: event.stepId, payload: {} };
        case "STEP_FINISHED":
        case "OBSERVER_RESULT":
            return { type: event.type, stepId: event.stepId, payload: event.result };
        case "ASSERTION_RESULT":
            return {
                type: event.type,
                stepId: event.stepId,
                assertionId: event.assertionId,
                payload: event.result,
            };
        case "CLEANUP_RESULT":
            return {
                type: event.type,
                payload: {
                    cleanupStatus: event.cleanupStatus,
                    ...(event.errorCode ? { errorCode: event.errorCode } : {}),
                },
            };
        case "CASE_FINISHED":
            return {
                type: "ATTEMPT_FINISHED",
                payload: {
                    outcome: event.result.outcome,
                    cleanupStatus: event.result.cleanupStatus,
                    ...(event.result.authentication ? { authentication: event.result.authentication } : {}),
                },
            };
    }
}
