// Private supervisor IPC. A phase may interleave assertions, but at most one
// request is in flight per worker. No origin or credential crosses this boundary.
import { randomUUID } from "node:crypto";
import type { Event } from "./protocol.ts";

export class DatasetChannel {
    private readonly emit: (event: Event) => void;
    private tail: Promise<void> = Promise.resolve();
    private pending?: { id: string; resolve: (result: unknown) => void };
    private queued = 0;
    private count = 0;
    private parts = 0;
    constructor(emit: (event: Event) => void) {
        this.emit = emit;
    }
    readonly read = async (version: string, parameters: object, signal: AbortSignal, filePart?: number) => {
        signal.throwIfAborted();
        if (
            this.queued >= 32 ||
            (filePart === undefined ? ++this.count > 256 : ++this.parts > 270) ||
            Buffer.byteLength(JSON.stringify(parameters)) > 60000
        )
            throw Error("DATASET_TRANSFER_LIMIT");
        this.queued++;
        const next = this.tail.then(async () => {
            signal.throwIfAborted();
            const id = randomUUID();
            const { promise, resolve } = Promise.withResolvers<unknown>();
            this.pending = { id, resolve };
            try {
                this.emit({
                    type: "DATASET_REQUEST",
                    id,
                    version,
                    parameters,
                    ...(filePart === undefined ? {} : { filePart }),
                });
                const result = await promise;
                signal.throwIfAborted();
                if (!result || typeof result !== "object") throw Error("DATASET_UNAVAILABLE");
                return result;
            } finally {
                delete this.pending;
            }
        });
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
    reply(id: string, result: unknown) {
        if (!this.pending || id !== this.pending.id) throw Error("unexpected dataset reply");
        this.pending.resolve(result);
        delete this.pending;
    }
}
