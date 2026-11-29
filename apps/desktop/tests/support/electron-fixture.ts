import { mkdtemp, realpath, rm } from "node:fs/promises";

type Application = { close(): Promise<void> };
type FixtureContext = {
    signal: AbortSignal;
    after(teardown: () => Promise<void>): void;
};

/**
 * 在临时目录写入或 Electron 启动前登记所有权，取消后等待在途操作交还进程句柄，再关闭应用及删除目录。
 */
export function electronFixture(context: FixtureContext, prefix: string) {
    const pending = new Set<Promise<unknown>>();
    const applications = new Set<Application>();
    let ownedDirectory: string | undefined;
    let closing = false;

    function assertOpen() {
        context.signal.throwIfAborted();
        if (closing) throw new Error("ELECTRON_FIXTURE_CLOSED");
    }

    async function prepare<T>(work: () => Promise<T>): Promise<T> {
        assertOpen();
        const task = Promise.resolve().then(() => {
            assertOpen();
            return work();
        });
        pending.add(task);
        try {
            const result = await task;
            assertOpen();
            return result;
        } finally {
            pending.delete(task);
        }
    }

    context.after(async () => {
        closing = true;
        await Promise.allSettled(pending);
        await Promise.all([...applications].map((app) => app.close()));
        if (ownedDirectory) await rm(ownedDirectory, { recursive: true, force: true });
    });

    return {
        directory: prepare(async () => {
            ownedDirectory = await mkdtemp(prefix);
            return realpath(ownedDirectory);
        }),
        prepare,
        launch<T extends Application>(start: () => Promise<T>): Promise<T> {
            return prepare(async () => {
                const app = await start();
                applications.add(app);
                return app;
            });
        },
    };
}
