import type { RecordingEvent } from "../../shared/recording";

// Keep a single consumer for the destructive poll. Forced teardown can abandon the queue,
// but a controlled close waits for the in-flight response and drains the frozen session.
export function recordingSession(
    id: string,
    send: (request: { id: string; op: string }) => Promise<unknown>,
    emit: (event: RecordingEvent) => void,
) {
    let pending: Promise<number> | undefined;
    let preparing: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    let timer = setTimeout(tick, 0);
    async function batch() {
        const { events } = (await send({ op: "poll", id })) as { events: RecordingEvent[] };
        if (!closing) for (const event of events) emit({ ...event, sessionId: id });
        return events.length;
    }
    async function tick() {
        if (preparing || closing) return;
        try {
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
        await pending;
        await send({ op: "prepare", id });
        while (!closing && (await batch()) > 0) {
            // The producer is frozen. Only an empty batch proves the queue has drained.
        }
        if (closing) throw new Error("VIEW_CLOSED");
    }
    return {
        id,
        prepare() {
            preparing ??= drain().catch((error) => {
                preparing = undefined;
                throw error;
            });
            return preparing;
        },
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
