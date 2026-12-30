import type { RecordingEvent } from "../../shared/recording";

// Keep a single consumer for the destructive poll. Forced teardown can abandon the queue,
// but a controlled close waits for the in-flight response and drains the frozen session.
/**
 * Coordinate polling, freezing and close for one native recorder. A controlled exit must await prepare,
 * persist the final draft and then request close. A forced teardown can skip preparation and
 * deliberately suppress late event delivery.
 */
export function recordingSession(
    id: string,
    send: (request: { id: string; op: string }) => Promise<unknown>,
    emit: (event: RecordingEvent) => void,
) {
    // Keep separate promises for the destructive poll, the queue drain and the durable export. A
    // finished drain can be reused after an export failure without fetching the same events again.
    let pending: Promise<number> | undefined;
    let preparing: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    let timer = setTimeout(tick, 0);
    // Tag each event with the session that issued the poll. A response can arrive after another view
    // has started recording, and it must never be attributed to that newer session.
    async function batch() {
        const { events } = (await send({ op: "poll", id })) as { events: RecordingEvent[] };
        if (!closing) for (const event of events) emit({ ...event, sessionId: id });
        return events.length;
    }
    async function tick() {
        if (preparing || closing) return;
        try {
            // Schedule the next tick only after the current poll settles. A fixed interval could
            // overlap destructive reads and emit their results in reverse order.
            pending = batch();
            await pending;
            if (!preparing && !closing) timer = setTimeout(tick, 500);
        } catch {
            if (!closing)
                emit({ sessionId: id, id: crypto.randomUUID(), navigation: 0, type: "notice", code: "VIEW_CLOSED" });
        }
    }
    async function drain() {
        clearTimeout(timer);
        // Clearing the timer only prevents future ticks. Complete the current read before freezing so
        // no earlier response is still carrying events when the drain reports success.
        await pending;
        await send({ op: "prepare", id });
        while (!closing && (await batch()) > 0) {
            // The producer is frozen. Only an empty batch proves the queue has drained.
        }
        if (closing) throw new Error("VIEW_CLOSED");
    }
    return {
        id,
        /**
         * Share a single drain between concurrent exit requests. Release a rejected preparation promise
         * so another attempt can reach the host, while preserving any outstanding poll failure.
         */
        prepare() {
            preparing ??= drain().catch((error) => {
                preparing = undefined;
                throw error;
            });
            return preparing;
        },
        /**
         * Ask the host to confirm durable publication for this exact session. A rejected IPC call
         * leaves the outcome uncertain, so retries must retain the same ID rather than starting another
         * recording.
         */
        close() {
            clearTimeout(timer);
            // Share a successful close forever, but let a failed caller retry. The host checks the current
            // editor grant and stored digest again even if the first attempt already published the file.
            closing ??= send({ op: "close", id }).then(
                () => undefined,
                (error) => {
                    closing = undefined;
                    throw error;
                },
            );
            return closing;
        },
    };
}
