import {
    installHostTransport,
    ApiError,
    CloudResourceAdapter,
    CloudReportAdapter,
    CloudAiAdapter,
    CloudAgentAdapter,
    type ReportAdapter,
} from "@veriq/web/desktop";
import type { PlatformComponents } from "@veriq/contracts";
import type { CloudOperation } from "../../shared/operations.generated";
import { readLocal } from "./local-query";
export { localResources } from "./local-query";
import { openDesktopStream } from "./stream";
import { nativeCloudReports } from "../features/reports/cloud-reports";
import catalog from "../../shared/operations.generated.json";

type S = PlatformComponents["schemas"];
const bridge = window.veriq;

/**
 * 共享 Cloud 适配器的相对路径只在 renderer 内转换成既定操作名称和结构参数，IPC 消息不携带路径或请求头；此匹配只负责兼
 * 容旧视图，宿主会重新独立检查全部授权与输入。
 */
function operation(path: string, method: string, data?: unknown, headers?: Record<string, string>): CloudOperation {
    const url = new URL("/api/v1" + path, "https://veriq.invalid");
    for (const [name, rule] of Object.entries(catalog)) {
        if (rule.method !== method) continue;
        const names: string[] = [];
        const pattern = rule.path.replace(/\{([^}]+)\}/g, (_all, name: string) => {
            names.push(name);
            return "([^/]+)";
        });
        const match = new RegExp("^" + pattern + "$").exec(url.pathname);
        if (!match) continue;
        const params = Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1]!)]));
        const query = Object.fromEntries(
            [...url.searchParams].map(([key, value]) => {
                const schema = (rule.queries as Record<string, { type?: string }>)[key];
                return [
                    key,
                    schema?.type === "integer" ? Number(value) : schema?.type === "boolean" ? value === "true" : value,
                ];
            }),
        );
        const turn = headers?.["X-VeriQ-Agent-Form"];
        if (turn !== undefined && !("agentForm" in rule && rule.agentForm)) throw new Error("HOST_HEADER_DENIED");
        if (headers && Object.keys(headers).some((key) => key !== "Idempotency-Key" && key !== "X-VeriQ-Agent-Form"))
            throw new Error("HOST_HEADER_DENIED");
        return {
            operation: name,
            ...(names.length ? { params } : {}),
            ...(url.search ? { query } : {}),
            ...(data === undefined ? {} : { data }),
            ...(turn === undefined ? {} : { agentFormTurnId: turn }),
            ...(headers?.["Idempotency-Key"] ? { idempotencyKey: headers["Idempotency-Key"] } : {}),
        } as CloudOperation;
    }
    throw new Error("HOST_OPERATION_UNAVAILABLE");
}

/**
 * 桌面只在挂载共享页面前安装一次传输，报告流按 renderer 消费速度逐块拉取并在组件取消时关闭；生成源码可以读取，原始证据
 * 与包下载使用另设的 native 方法保持宿主边界。
 */
export function installDesktopTransport(): void {
    installHostTransport({
        json: async (path, method, data, signal, headers) => {
            signal?.throwIfAborted();
            const command = operation(path, method, data, headers);
            const value = await bridge.cloud(command).catch((error: unknown) => {
                signal?.throwIfAborted();
                const failure = error instanceof Error && /\bHOST_HTTP_([45]\d\d) ([A-Z_]{1,80})$/.exec(error.message);
                if (failure) throw new ApiError(failure[2]!, failure[2]!, Number(failure[1]), "");
                throw error;
            });
            if (
                command.operation !== "createTableQuery" &&
                !(
                    command.operation === "previewHttpDataset" &&
                    command.data.samplePage &&
                    !("id" in command.data.samplePage)
                )
            )
                signal?.throwIfAborted();
            return value;
        },
        binary: async (path, signal) => {
            signal?.throwIfAborted();
            const value = await bridge.cloud(operation(path, "GET"));
            signal?.throwIfAborted();
            if (!(value instanceof Uint8Array)) throw new Error("INVALID_SOURCE_BYTES");
            return new Response(new Uint8Array(value));
        },
        stream: (path, data, signal) => openDesktopStream(bridge, operation(path, "POST", data), signal),
    });
}

/**
 * 云端页面复用已有业务适配器，证据按钮转为宿主确认后的 native 操作，签名包按钮直接下载并验签；业务资源的编辑与 AI 调用
 * 仍然经过当前成员的普通会话授权。
 */
export function cloudAdapters(workspaceId: string) {
    const resources = new CloudResourceAdapter(workspaceId);
    const reports = new CloudReportAdapter(workspaceId);
    const reportAdapter = nativeCloudReports(workspaceId, reports, (input) => bridge.artifact(input));
    return {
        resources,
        reports: reportAdapter,
        ai: new CloudAiAdapter(workspaceId),
        conversation: new CloudAgentAdapter(workspaceId),
    };
}

/**
 * 本地报告读取真实 SQLite 快照并映射到共享报告组件，轮询只用于读取已持久化进度而不生成事件；原始证据由 native 授权路径
 * 处理，离线报告不会冒充在线正式门禁通过。
 */
export class DesktopLocalReports implements ReportAdapter {
    readonly readOnly = true;
    private attempts = new Map<string, string>();
    /**
     * 本地报告适配器固定绑定一个已经选定的工作区，后续每次读取仍比较后台快照中的实际工作区；公开只读属性只控制共享视图
     * 的交互能力，不能代替 Node 对原始证据的授权。
     */
    constructor(readonly workspaceId: string) {}
    private run(attemptId: string) {
        const run = this.attempts.get(attemptId);
        if (!run) throw new Error("ATTEMPT_NOT_FOUND");
        return run;
    }
    list: ReportAdapter["list"] = (query, signal) =>
        readLocal({ operation: "runPage", workspaceId: this.workspaceId, query }, signal);
    cases: ReportAdapter["cases"] = async (runId, query, signal) => {
        const page = await readLocal<S["ReportCasePageEnvelope"]["data"]>(
            { operation: "casesPage", workspaceId: this.workspaceId, runId, query },
            signal,
        );
        for (const row of page.items) for (const attempt of row.attempts) this.attempts.set(attempt.id, runId);
        return page;
    };
    header: ReportAdapter["header"] = (runId, signal) =>
        readLocal({ operation: "reportHeader", workspaceId: this.workspaceId, runId }, signal);
    report: ReportAdapter["report"] = async (runId, signal) => {
        const { finishedCaseCount: _, ...header } = await this.header(runId, signal);
        return { ...header, cases: [] };
    };
    display: ReportAdapter["display"] = (runId, attemptId, signal) =>
        readLocal({ operation: "reportDisplay", workspaceId: this.workspaceId, runId, attemptId }, signal);
    history: ReportAdapter["history"] = (attemptId, afterSequence, signal) =>
        readLocal(
            {
                operation: "reportEvents",
                workspaceId: this.workspaceId,
                runId: this.run(attemptId),
                attemptId,
                afterSequence,
            },
            signal,
        );
    artifacts: ReportAdapter["artifacts"] = (attemptId, query, signal) =>
        readLocal(
            { operation: "artifactPage", workspaceId: this.workspaceId, runId: this.run(attemptId), attemptId, query },
            signal,
        );
    /**
     * 共享 Web 的 Blob 下载接口在本地适配器中明确拒绝，原始证据必须经过 main 的确认和原生查看保存流程；调用方不能因为
     * 报告描述可见就绕过主机授权获取文件内容。
     */
    download = async (): Promise<Blob> => {
        throw new Error("NATIVE_ARTIFACT_REQUIRED");
    };
    /**
     * 审计页通过当前本机作用域请求统一分页元数据。旧离线档案只有执行事件与报告历史，宿主对审计集合返回真实空页。
     */
    audit: ReportAdapter["audit"] = (query, signal) =>
        readLocal({ operation: "auditPage", workspaceId: this.workspaceId, query }, signal);
    /**
     * 原生证据动作携带固定的 local 标记及已登记的 Run 关联交给宿主，保存、Trace 和截图是有限动作集合；调用方不能加入路
     * 径或自定义程序，也不能改变已有 Attempt 的归属。
     */
    nativeArtifact = async (attemptId: string, artifactId: string, action: "save" | "trace" | "preview") =>
        bridge.artifact({ local: true, runId: this.run(attemptId), attemptId, artifactId, action });
    /**
     * 离线订阅按一秒间隔重新读取真实报告并在终结或取消时停止，定时器只是读取节奏而非业务完成信号；AbortSignal 在等待和
     * 读取之后都检查，切换视图不会继续投递旧报告。
     */
    subscribe: ReportAdapter["subscribe"] = (id, receive, signal) =>
        this.subscribeHeader(id, ({ finishedCaseCount: _, ...header }) => receive({ ...header, cases: [] }), signal);
    subscribeHeader: ReportAdapter["subscribeHeader"] = async (runId, receive, signal) => {
        while (!signal.aborted) {
            const report = await this.header(runId, signal);
            signal.throwIfAborted();
            receive(report);
            if (report.run.state === "FINISHED") return;
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    signal.removeEventListener("abort", abort);
                    resolve();
                }, 1000);
                const abort = () => {
                    clearTimeout(timer);
                    resolve();
                };
                signal.addEventListener("abort", abort, { once: true });
            });
        }
    };
}
