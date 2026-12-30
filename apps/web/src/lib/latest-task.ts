/**
 * The scheduler keeps only one in-flight task and one overwritable pending input, so slow
 * transport cannot turn consecutive edits into a closure queue retaining every body version.
 */
export function latestTask<Task>(options: {
    /**
     * Process a selected input to completion before the next pending input starts.
     */
    run(task: Task): Promise<void>;
    /**
     * Report the input that actually failed even if a newer edit has already replaced the pending
     * value.
     */
    failed(task: Task, error: unknown): void;
    /**
     * Report active and pending work as a bounded count. Two means one task is running and one newer
     * value is waiting.
     */
    busy(count: 0 | 1 | 2): void;
}) {
    let pending: { value: Task } | undefined;
    let running = false,
        closed = false;
    async function drain() {
        running = true;
        try {
            while (!closed && pending) {
                // Detach the selected input before awaiting transport. Submissions during the await now
                // replace only the pending slot and cannot alter the input associated with a failure.
                const current = pending;
                pending = undefined;
                options.busy(1);
                try {
                    await options.run(current.value);
                } catch (error) {
                    options.failed(current.value, error);
                }
            }
        } finally {
            running = false;
            options.busy(0);
        }
    }
    return {
        /**
         * Replace the pending value without interrupting a request already in flight. Use this for
         * successive full snapshots where intermediate edits can be superseded.
         */
        submit(value: Task) {
            if (closed) return;
            pending = { value };
            options.busy(running ? 2 : 1);
            if (!running) void drain();
        },
        /**
         * Discard queued work and reject future submissions. The active operation still settles through
         * its own promise and cancellation mechanism.
         */
        close() {
            closed = true;
            pending = undefined;
            if (!running) options.busy(0);
        },
    };
}
