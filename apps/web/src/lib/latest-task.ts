/**
 * The scheduler keeps only one in-flight task and one overwritable pending input, so slow
 * transport cannot turn consecutive edits into a closure queue retaining every body version.
 */
export function latestTask<Task>(options: {
    run(task: Task): Promise<void>;
    failed(task: Task, error: unknown): void;
    busy(count: 0 | 1 | 2): void;
}) {
    let pending: { value: Task } | undefined;
    let running = false,
        closed = false;
    async function drain() {
        running = true;
        try {
            while (!closed && pending) {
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
        submit(value: Task) {
            if (closed) return;
            pending = { value };
            options.busy(running ? 2 : 1);
            if (!running) void drain();
        },
        close() {
            closed = true;
            pending = undefined;
            if (!running) options.busy(0);
        },
    };
}
