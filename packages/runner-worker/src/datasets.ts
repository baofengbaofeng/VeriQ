// Private supervisor IPC. A phase may interleave assertions, but at most one
// request is in flight per worker. No origin or credential crosses this boundary.
import { randomUUID } from "node:crypto";
import type { Event } from "./protocol.ts";

/**
 * Serialize managed dataset and file lookups over the single request slot in the supervisor. The queue
 * limits simultaneous demand. Separate lifetime counters bound total reads and chunks even when earlier
 * calls have completed.
 */
export class DatasetChannel {
    private readonly emit: (event: Event) => void;
    private tail: Promise<void> = Promise.resolve();
    private pending?: { id: string; resolve: (result: unknown) => void };
    private queued = 0;
    private count = 0;
    private parts = 0;
    /**
     * Use the event sender from this attempt’s bound session. Replies must return through this same
     * channel instance for correlation.
     */
    constructor(emit: (event: Event) => void) {
        this.emit = emit;
    }
    /**
     * Schedule one version-scoped lookup. A zero part index means the first file chunk. Omitting the
     * index selects a dataset query. Cancellation before dispatch prevents emission, while a dispatched
     * request keeps the slot until its reply arrives or the process exits.
     */
    readonly read = async (version: string, parameters: object, signal: AbortSignal, filePart?: number) => {
        signal.throwIfAborted();
        if (
            // The byte budget applies to the JSON representation on the wire. Counting characters
            // instead would underestimate non-ASCII parameters. The lifetime counters are charged
            // before the size check.
            this.queued >= 32 ||
            (filePart === undefined ? ++this.count > 256 : ++this.parts > 270) ||
            Buffer.byteLength(JSON.stringify(parameters)) > 60000
        )
            throw Error("DATASET_TRANSFER_LIMIT");
        this.queued++;
        // Check cancellation again when the caller reaches the front of the queue. Its deadline may
        // have elapsed while a previous lookup was in flight.
        const next = this.tail.then(async () => {
            signal.throwIfAborted();
            const id = randomUUID();
            const { promise, resolve } = Promise.withResolvers<unknown>();
            // Install the resolver before emitting the request. Even a synchronous reply from an
            // in-process transport must find the correct pending ID.
            this.pending = { id, resolve };
            try {
                this.emit({
                    type: "DATASET_REQUEST",
                    id,
                    version,
                    parameters,
                    ...(filePart === undefined ? {} : { filePart }),
                });
                // Consume the reply before testing cancellation so the next lookup cannot overlap a
                // request that the supervisor still considers outstanding.
                const result = await promise;
                signal.throwIfAborted();
                if (!result || typeof result !== "object") throw Error("DATASET_UNAVAILABLE");
                return result;
            } finally {
                delete this.pending;
            }
        });
        // Expose the original result or failure to the caller while keeping the sequencing promise
        // usable after rejection. Releasing a queue slot must not reset the lifetime request budgets.
        this.tail = next
            .then(
                () => {},
                () => {},
            )
            .finally(() => {
                this.queued--;
            });
        return next;
    };
    /**
     * Accept one response for the live request and clear the slot synchronously. Duplicate or
     * unexpected IDs are protocol failures even if the next queued caller wants the same version.
     */
    reply(id: string, result: unknown) {
        if (!this.pending || id !== this.pending.id) throw Error("unexpected dataset reply");
        this.pending.resolve(result);
        delete this.pending;
    }
}
