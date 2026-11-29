import { useCollectionPage, CollectionControls } from "../../collection-page";
/**
 * 后台任务按员工、工作区和会话独立读取，用户切换会话会取消轮询和写入回执，停止跟进只影响对应任务。
 */
import { useRef, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { tx } from "../../locale";
import { useOperationFeedback } from "../../operation-feedback";
import { agentErrorCode, observeAgentRead, type AgentSchemas, type CloudAgentAdapter } from "./adapters";
import { AgentError, agentOperationError, agentProblem } from "./feedback";

type Task = AgentSchemas["AgentTask"];
type TaskScope = {
    runIds: string[];
    owner: string;
    workspaceId: string;
    sessionId: string;
    signal: AbortSignal;
    adapter: CloudAgentAdapter;
    onReadDenied: (error: unknown) => void;
    enabled: boolean;
};

const active = (task: Task) => task.state === "QUEUED" || task.state === "FOLLOWING" || task.state === "ANALYZING";
const states = {
    QUEUED: "Queued for follow-up",
    FOLLOWING: "Following run",
    ANALYZING: "Analyzing run",
    COMPLETED: "Follow-up complete",
    STOPPED: "Stopped following",
    FAILED: "Follow-up failed",
} satisfies Record<Task["state"], string>;

/**
 * 列表和任务写入共享本会话的取消边界，任务的运行时间独立于单次接口请求，主对话可以继续发送消息。
 */
export function useAgentTasks({
    runIds,
    owner,
    workspaceId,
    sessionId,
    signal,
    adapter,
    onReadDenied,
    enabled,
}: TaskScope) {
    const key = ["workspace", workspaceId, "agent", owner, "session", sessionId, "tasks"];
    const cache = useQueryClient();
    const { showFailure } = useOperationFeedback();
    const mutation = useRef(false);
    const [busy, setBusy] = useState(false);
    const requests = useRef(
        new Map<string, { requestId: string; previousTaskId: string | undefined; analyze: boolean }>(),
    );
    const query = useCollectionPage({
        queryKey: key,
        enabled,
        queryFn: ({ pageParam, signal: request }) => {
            const scope = AbortSignal.any([signal, request]);
            return observeAgentRead(adapter.tasks(sessionId, pageParam, scope), scope, onReadDenied);
        },
        refetchOnMount: "always",
        refetchInterval: (query) => (query.state.data?.items.some(active) ? 2_000 : 8_000),
    });
    const items = enabled && query.isSuccess && query.isFetchedAfterMount ? query.data.items : undefined;

    // 每张运行卡独立读取同一会话和确切运行的任务，服务端优先返回活动项，列表筛选不会改变跟进资格。
    const latest = useQueries({
        queries: runIds.map((runId) => ({
            queryKey: [...key, "run", runId],
            enabled,
            queryFn: ({ signal: request }: { signal: AbortSignal }) => {
                const scope = AbortSignal.any([signal, request]);
                return observeAgentRead(
                    adapter.tasks(sessionId, { runId, page: 1, size: 1 }, scope),
                    scope,
                    onReadDenied,
                );
            },
            refetchInterval: 2000,
            refetchOnMount: "always" as const,
        })),
    });
    const status = (runId: string) => latest[runIds.indexOf(runId)];
    const canFollow = (runId: string) => {
        const result = status(runId);
        return enabled && !!result?.isSuccess && result.isFetchedAfterMount && !result.data.items.some(active);
    };

    async function update(send: () => Promise<Task>) {
        if (!enabled || mutation.current || signal.aborted) return;
        mutation.current = true;
        setBusy(true);
        try {
            const task = await send();
            signal.throwIfAborted();
            requests.current.delete(task.runId);
            await cache.invalidateQueries({ queryKey: key });
        } catch (failure) {
            if (!signal.aborted) {
                if (agentErrorCode(failure) === "AUTHENTICATION_REQUIRED") onReadDenied(failure);
                else showFailure(agentOperationError(failure));
            }
        } finally {
            mutation.current = false;
            if (!signal.aborted) {
                setBusy(false);
                void query.refetch();
            }
        }
    }

    function follow(runId: string, analyze = false) {
        if (!canFollow(runId)) return;
        void update(() => {
            // 请求应答丢失时沿用同一编号，服务器若已记录新的任务，后续重新跟进则登记一次新的手动委托。
            const previousTaskId = status(runId)?.data?.items[0]?.id;
            const pending = requests.current.get(runId);
            const requestId =
                pending && pending.analyze === analyze && pending.previousTaskId === previousTaskId
                    ? pending.requestId
                    : crypto.randomUUID();
            requests.current.set(runId, { requestId, previousTaskId, analyze });
            return adapter.follow(sessionId, { requestId, runId, ...(analyze ? { analyze: true } : {}) }, signal);
        });
    }

    return {
        items,
        enabled,
        view: query.view,
        error: query.error,
        retry: () => void query.refetch(),
        busy,
        follow,
        canFollow,
        stop: (taskId: string) => void update(() => adapter.stopFollowing(sessionId, taskId, signal)),
    };
}

/**
 * 同一运行可以有多次独立跟进，历史按服务端返回的任务标识展示，只有当前活跃的任务提供停止入口。
 */
export function BackgroundTasks({
    tasks,
    editable,
    canReadAnalysis,
}: {
    tasks: ReturnType<typeof useAgentTasks>;
    editable: boolean;
    canReadAnalysis: boolean;
}) {
    if (tasks.error) return <AgentError error={tasks.error} retry={tasks.retry} />;
    if (!tasks.enabled) return null;
    return (
        <section className="vq-agent-card" aria-label={tx("Background tasks")}>
            <h4>{tx("Background tasks")}</h4>
            <CollectionControls label={tx("Background tasks")} view={tasks.view} />
            <ul>
                {tasks.items?.map((task) => (
                    <li key={task.id}>
                        <code>{task.runId}</code>
                        <p>
                            {tx(states[task.state])} ·{" "}
                            {tx(task.mode === "AUTO" ? "Automatic delegation" : "Manual delegation")}
                        </p>
                        {task.outcome && <p>{task.outcome}</p>}
                        {canReadAnalysis && task.analysis && (
                            <>
                                <h5>{tx("Run analysis")}</h5>
                                <p>{task.analysis.basis}</p>
                                <ul>
                                    {[...new Set(task.analysis.suggestions)].map((suggestion) => (
                                        <li key={suggestion}>{suggestion}</li>
                                    ))}
                                </ul>
                            </>
                        )}
                        {task.errorCode && <p>{agentProblem(task.errorCode)}</p>}
                        {editable && active(task) && (
                            <button type="button" disabled={tasks.busy} onClick={() => tasks.stop(task.id)}>
                                {tx("Stop following")}
                            </button>
                        )}
                    </li>
                ))}
            </ul>
        </section>
    );
}
