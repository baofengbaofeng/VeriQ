/**
 * 调度器仅保留一个在途任务和一个可覆盖的待发输入，慢传输不会让连续编辑形成保留所有正文版本的闭包队列。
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
