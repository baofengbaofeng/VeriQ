import { diagnosticFetch } from "@veriq/runtime/diagnostics";
import type { Session } from "electron";
import { type NativeAuthorization, OAuthTransportUnavailable } from "./oauth";
import { createHash } from "node:crypto";
import type { PlatformComponents } from "@veriq/contracts";
import type { CloudOperation } from "../../shared/operations.generated";
import { parseSchema, resolveOperation, type ResolvedOperation } from "../ipc/policy";
import { object } from "../../shared/ipc-payload.js";
import { isTransientGateway, isTransientNetworkError } from "../transport";

type S = PlatformComponents["schemas"];
/**
 * 公开登录状态只包含当前用户资料与到期时间，OAuth 凭证只由宿主持有；独立投影避免将服务端完整会话中的凭证字段传入页面。
 */
export type PublicSession = Pick<S["SessionDTO"], "user" | "expiresAt">;

// 宿主使用服务端每名员工的查询配额及空闲期限，在途创建也预占一个位置，避免收到回执后无法登记。
const maxIssuedTables = 32;
const tableIdleMs = 30 * 60_000;
type IssuedTable = {
    params: { workspaceId: string; queryId: string };
    identity: AbortSignal;
    scope: AbortSignal;
    expiresAt: number;
    activeRequests: number;
    closing?: Promise<unknown>;
};

export class HostHttpError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
    ) {
        super(code);
    }
}

/**
 * 控制地址配置仅接受完整 HTTPS Origin 或本机开发 HTTP Origin，拒绝路径、用户信息和查询字符串；包中的签发者标签不能替代
 * 这个明确配置的认证目的地。
 */
export function controlOrigin(value: string): string {
    const url = new URL(value);
    if (
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash ||
        !(
            url.protocol === "https:" ||
            (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        )
    )
        throw new Error("CONTROL_ORIGIN_INVALID");
    return url.origin;
}

/**
 * 员工业务传输只发送宿主持有的 OAuth 访问令牌，固定控制 Origin 和受限操作在切换员工或工作区后立即失效。
 */
export class HostSession {
    private lifetime = new AbortController();
    private tableReceipts = new AbortController();
    private readonly issuedTables = new Set<IssuedTable>();
    private readonly pendingTableCreates = new Set<symbol>();
    private authentication: Promise<unknown> = Promise.resolve();
    private retired = false;
    private streams = new Map<string, ReadableStreamDefaultReader<Uint8Array>>();
    private pendingStreams = new Set<string>();
    workspace: S["WorkspaceDTO"] | undefined;
    user: PublicSession | undefined;
    readonly origin: string;

    /**
     * 宿主接收固定 Origin、受限网络适配器和独立 OAuth 授权器，公开状态不含凭证；设备注册与执行令牌使用另一条后台通路。
     */
    constructor(
        private readonly session: Pick<Session, "fetch" | "clearStorageData">,
        origin: string,
        private readonly onInvalidate?: () => void,
        private readonly oauth?: NativeAuthorization,
    ) {
        this.origin = controlOrigin(origin);
    }

    /**
     * 业务请求先取得当前访问令牌再检查请求代次，统一省略 Cookie、Origin 和 CSRF；旧请求不能使用新员工身份发送。
     */
    private async response(
        operation: ResolvedOperation,
        lifetime = this.lifetime.signal,
        owner = lifetime,
        dispatchScope?: AbortSignal,
    ): Promise<Response> {
        if (this.retired) throw new Error("HOST_SESSION_CHANGED");
        if (!this.oauth) throw new Error("OAUTH_NOT_CONFIGURED");
        let token: string;
        try {
            token = await this.oauth.accessToken();
        } catch (error) {
            if (!owner.aborted && !(error instanceof OAuthTransportUnavailable)) this.invalidate();
            throw error;
        }
        // 等待令牌期间切换工作区时取消尚未发出的创建请求，已发送的请求仍接收回执供原员工身份清理。
        if (lifetime.aborted || dispatchScope?.aborted) throw new Error("HOST_SESSION_CHANGED");
        return diagnosticFetch(this.session.fetch.bind(this.session), "desktop.control", this.origin + operation.path, {
            method: operation.method,
            credentials: "omit",
            redirect: "error",
            signal: AbortSignal.any([lifetime, AbortSignal.timeout(60000)]),
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
                ...(operation.agentFormTurnId ? { "X-VeriQ-Agent-Form": operation.agentFormTurnId } : {}),
                ...(operation.idempotencyKey ? { "Idempotency-Key": operation.idempotencyKey } : {}),
            },
            ...(operation.data === undefined ? {} : { body: JSON.stringify(operation.data) }),
        });
    }

    /**
     * 普通 JSON 响应通过流式读取实施三十二 MiB 上限，错误响应也不能绕过该限制；仅标准大写错误码可透传到界面，服务端返
     * 回的 HTML、任意异常文字或缺失数据封套都不会成为可信 DTO。每次读取先累计实际字节，再保存本块。
     * 超过上限立即进入 finally 取消 reader。成功读取同样释放流，不让旧响应占据连接。Buffer 合并发生在上限检查之后。
     * JSON.parse 失败直接拒绝，不返回空成功对象。object 拒绝数组或非对象封套。
     * 非成功状态在读取错误码后才区分认证问题。ENROLLMENT_INVALID 属于设备流程错误。它不能撤销仍然有效的普通员工登录。
     * 其它 401 撤销用户摘要、工作区和旧订阅。HTTP 成功但没有 data 字段也视为协议错误。
     * 登录状态单独投影为无凭证的公开结果。
     */
    private async json(
        operation: ResolvedOperation,
        lifetime = this.lifetime.signal,
        { owner = lifetime, dispatchScope }: { owner?: AbortSignal; dispatchScope?: AbortSignal } = {},
    ): Promise<unknown> {
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        const response = await this.response(operation, lifetime, owner, dispatchScope);
        if (lifetime.aborted) {
            await response.body?.cancel();
            throw new Error("HOST_SESSION_CHANGED");
        }
        if (response.status === 204 && operation.method === "DELETE" && /\/table-queries\/[^/]+$/.test(operation.path))
            return;
        const reader = response.body?.getReader();
        const parts: Uint8Array[] = [];
        let length = 0;
        if (reader)
            try {
                while (true) {
                    const part = await reader.read();
                    if (part.done) break;
                    length += part.value.length;
                    if (length > 32 * 1024 * 1024) throw new Error("HOST_RESPONSE_LIMIT");
                    parts.push(part.value);
                }
            } finally {
                await reader.cancel();
            }
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        const envelope = object(JSON.parse(Buffer.concat(parts).toString("utf8")));
        if (!response.ok) {
            if (!owner.aborted && response.status === 401 && envelope.code !== "ENROLLMENT_INVALID") this.invalidate();
            throw new HostHttpError(
                response.status,
                typeof envelope.code === "string" && /^[A-Z_]{1,80}$/.test(envelope.code)
                    ? envelope.code
                    : "CLOUD_REQUEST_FAILED",
            );
        }
        if (!Object.hasOwn(envelope, "data")) throw new Error("INVALID_HOST_RESPONSE");
        const data = envelope.data;
        return data;
    }

    private serializeAuthentication<T>(work: () => Promise<T>, changesIdentity = false): Promise<T> {
        // 同一宿主按请求顺序完成员工授权与上游清理，旧退出必须先结束，避免在新登录后删除另一轮刷新凭据。
        const next = this.authentication.then(async () => {
            if (this.retired) throw new Error("HOST_SESSION_CHANGED");
            if (!changesIdentity) return work();
            const receipts = this.tableReceipts;
            this.revokeTables();
            try {
                return await work();
            } finally {
                if (this.tableReceipts === receipts) this.tableReceipts = new AbortController();
            }
        });
        this.authentication = next.catch(() => {});
        return next;
    }

    /**
     * 取消只终止当前系统浏览器授权的宿主等待，不向 renderer 暴露回调地址、状态随机值或任何可复用认证凭据。
     */
    cancelLogin(): void {
        this.oauth?.cancel();
    }

    /**
     * 安全 CI 摘要的 XML 只交给原生保存入口，宿主仍校验固定操作、当前工作区和正文上限，不能成为任意下载通道。
     */
    async download(operation: CloudOperation): Promise<Uint8Array> {
        if (operation.operation !== "getCIJUnit") throw new Error("IPC_OPERATION_DENIED");
        const lifetime = this.lifetime.signal;
        const response = await this.response(resolveOperation(operation, this.workspace?.id));
        if (!response.ok) throw new Error("DOWNLOAD_DENIED");
        const bytes = await this.bytes(response, 1024 * 1024);
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        return bytes;
    }

    /**
     * 登录只启动宿主系统浏览器授权，再调用同一服务端会话接口确认员工；渲染进程始终只得到用户资料与到期时间。
     */
    login(): Promise<PublicSession> {
        return this.serializeAuthentication(async () => {
            if (!this.oauth) throw new Error("OAUTH_NOT_CONFIGURED");
            this.invalidate();
            const lifetime = this.lifetime.signal;
            await this.oauth.login();
            const value = parseSchema(
                "SessionDTO",
                await this.json(resolveOperation({ operation: "session" }, undefined)),
            );
            if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
            this.invalidate(false);
            this.user = { user: value.user, expiresAt: value.expiresAt };
            return this.user;
        }, true);
    }

    /**
     * 恢复使用平台保护的刷新凭据取得新访问令牌，再由服务端检查当前员工和授权家族；本机缓存不能证明会话有效。
     */
    restore(): Promise<PublicSession> {
        return this.serializeAuthentication(async () => {
            const lifetime = this.lifetime.signal;
            const value = parseSchema(
                "SessionDTO",
                await this.json(resolveOperation({ operation: "session" }, undefined)),
            );
            if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
            if (this.user && this.user.user.id !== value.user.id) this.invalidate(false);
            this.user = { user: value.user, expiresAt: value.expiresAt };
            return this.user;
        });
    }

    /**
     * 业务操作沿共享生产契约校验名称、正文和工作区，当前角色仍由服务端判断；二进制证据使用单独原生交付入口。
     */
    async cloud(operation: CloudOperation): Promise<unknown> {
        if (operation.operation === "session") return { ...(await this.restore()), csrfToken: "not-applicable" };
        if (operation.operation === "logout") {
            await this.logout();
            return {};
        }
        const workspace = this.workspace;
        const lifetime = this.lifetime.signal;
        const resolved = resolveOperation(operation, workspace?.id);
        if (resolved.kind !== "json" && resolved.kind !== "source") throw new Error("IPC_OPERATION_DENIED");
        if (resolved.kind === "source" && "query" in operation && operation.query?.path) {
            const response = await this.response(resolved);
            if (!response.ok) throw new Error("SOURCE_DOWNLOAD_FAILED");
            const data = await this.bytes(response, 1024 * 1024);
            if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
            return data;
        }
        if (operation.operation === "previewHttpDataset" && operation.data.samplePage) {
            const sample = operation.data.samplePage;
            if (!("id" in sample)) return this.createTable(resolved, operation.params.workspaceId, lifetime, true);
            const issued = this.findTable({ workspaceId: operation.params.workspaceId, queryId: sample.id });
            if (issued) return this.accessTable(issued, resolved, lifetime);
        }
        if (operation.operation === "createTableQuery")
            return this.createTable(resolved, operation.params.workspaceId, lifetime);
        if (
            operation.operation === "queryTableRows" ||
            operation.operation === "replaceTableQuery" ||
            operation.operation === "closeTableQuery"
        ) {
            const table = this.findTable(operation.params);
            if (table) return this.accessTable(table, resolved, lifetime);
        }
        const data = await this.json(resolved);
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        if (operation.operation === "changePassword" || operation.operation === "revokeAccountSessions") {
            this.invalidate();
            await this.oauth?.logout();
        }
        if (operation.operation === "renameWorkspace" && workspace === this.workspace && workspace) {
            this.workspace = parseSchema("WorkspaceDTO", data);
        }
        if (operation.operation === "archiveWorkspace" && workspace === this.workspace && workspace) {
            this.workspace = { ...workspace, archived: true };
        }
        return data;
    }

    /**
     * 只允许宿主把当前员工自己的待送达事件补传到固定控制端。后台故障由 outbox 重试。
     */
    async uploadAudit(userId: string, events: S["DesktopAuditEvent"][]): Promise<string[]> {
        const lifetime = this.lifetime.signal;
        if (!this.oauth || this.user?.user.id !== userId || this.retired) throw new Error("HOST_SESSION_CHANGED");
        const token = await this.oauth.accessToken();
        if (lifetime.aborted || this.user?.user.id !== userId) throw new Error("HOST_SESSION_CHANGED");
        const response = await this.session.fetch(this.origin + "/api/v1/audit/desktop-events", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(parseSchema("DesktopAuditBatch", { events })),
            credentials: "omit",
            redirect: "error",
            signal: AbortSignal.any([lifetime, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error("DESKTOP_AUDIT_UPLOAD_FAILED");
        }
        const body = JSON.parse(Buffer.from(await this.bytes(response, 16 * 1024)).toString("utf8"));
        if (lifetime.aborted || this.user?.user.id !== userId) throw new Error("HOST_SESSION_CHANGED");
        const result = parseSchema("DesktopAuditReceiptEnvelope", body).data.accepted;
        const accepted = new Set(result);
        if (
            result.length !== events.length ||
            accepted.size !== events.length ||
            events.some(({ id }) => !accepted.has(id))
        )
            throw new Error("INVALID_DESKTOP_AUDIT_RECEIPT");
        return result;
    }

    private findTable(params: IssuedTable["params"]): IssuedTable | undefined {
        for (const table of this.issuedTables)
            if (table.params.workspaceId === params.workspaceId && table.params.queryId === params.queryId)
                return table;
    }

    private pruneTables(): void {
        const now = Date.now();
        for (const table of this.issuedTables)
            if (!table.closing && table.activeRequests === 0 && table.expiresAt <= now) this.issuedTables.delete(table);
    }

    /**
     * 创建发送前预留登记位置，同一身份收到服务端回执并校验后，签发的标识才可用于跨工作区清理。
     * 登记保留工作区和身份代次，正文、修订与查询结果均只随当前请求传递。
     */
    private async createTable(operation: ResolvedOperation, workspaceId: string, scope: AbortSignal, sample = false) {
        const identity = this.tableReceipts.signal;
        this.pruneTables();
        if (this.issuedTables.size + this.pendingTableCreates.size >= maxIssuedTables)
            throw new HostHttpError(429, "TABLE_QUERY_LIMIT");
        const slot = Symbol();
        this.pendingTableCreates.add(slot);
        let receipt: S["TableQueryDTO"];
        let payload: unknown;
        try {
            payload = await this.json(operation, identity, { owner: scope, dispatchScope: scope });
            receipt = parseSchema(
                "TableQueryDTO",
                sample && payload && typeof payload === "object" && "context" in payload ? payload.context : payload,
            );
        } finally {
            this.pendingTableCreates.delete(slot);
        }
        if (identity.aborted) throw new Error("HOST_SESSION_CHANGED");
        const params = { workspaceId, queryId: receipt.id };
        const table = this.findTable(params) ?? { params, identity, scope, expiresAt: 0, activeRequests: 0 };
        table.expiresAt = Date.now() + tableIdleMs;
        this.issuedTables.add(table);
        if (scope.aborted) {
            await this.cleanupTable(table);
            throw new Error("HOST_SESSION_CHANGED");
        }
        return sample ? payload : receipt;
    }

    private forgetMissingTable(table: IssuedTable, error: unknown): void {
        if (
            error instanceof HostHttpError &&
            ((error.status === 404 && error.code === "TABLE_QUERY_NOT_FOUND") ||
                (error.status === 410 && error.code === "TABLE_QUERY_EXPIRED"))
        )
            this.issuedTables.delete(table);
    }

    private closeTable(table: IssuedTable): Promise<unknown> {
        if (!table.closing) {
            const close = resolveOperation(
                { operation: "closeTableQuery", params: table.params },
                table.params.workspaceId,
            );
            table.closing = this.json(close, table.identity, { owner: table.scope })
                .then((data) => {
                    this.issuedTables.delete(table);
                    return data;
                })
                .catch((error: unknown) => {
                    this.forgetMissingTable(table, error);
                    throw error;
                })
                .finally(() => {
                    delete table.closing;
                });
        }
        return table.closing;
    }

    /**
     * 读写请求仍随当前工作区一起撤销，响应确认服务端已使用上下文后才延长宿主登记的空闲期限。
     * 待读取结束前保留登记，避免分页响应跨越原空闲期限时丢失归属。关闭请求与换区清理共享实际网络回执。
     */
    private async accessTable(table: IssuedTable, operation: ResolvedOperation, scope: AbortSignal): Promise<unknown> {
        table.activeRequests++;
        try {
            const closing = operation.method === "DELETE";
            const data = await (closing ? this.closeTable(table) : this.json(operation, scope));
            if (scope.aborted) throw new Error("HOST_SESSION_CHANGED");
            if (!closing) table.expiresAt = Date.now() + tableIdleMs;
            return data;
        } catch (error) {
            this.forgetMissingTable(table, error);
            if (scope.aborted) throw new Error("HOST_SESSION_CHANGED");
            throw error;
        } finally {
            table.activeRequests--;
        }
    }

    /**
     * 换区时先等已经发出的正常关闭请求结束，成功或确认对象不存在均释放登记，其余失败补偿一次。
     * 补偿结束即释放宿主登记，网络失败时服务端空闲期限处理剩余对象。
     */
    private async cleanupTable(table: IssuedTable): Promise<void> {
        if (table.closing) await table.closing.catch(() => {});
        if (!this.issuedTables.has(table) || table.identity.aborted) return;
        await this.closeTable(table).catch(() => {});
        this.issuedTables.delete(table);
    }

    private revokeTables(): void {
        this.tableReceipts.abort();
        this.issuedTables.clear();
        this.pendingTableCreates.clear();
    }

    /**
     * 工作区选择通过服务端当前成员检查后才替换窗口作用域，旧订阅会在切换瞬间关闭；即使存在先前列表缓存，也不允许直接拿
     * 缓存角色建立新的宿主授权。先访问目标工作区端点，复用服务器成员检查。检查失败时不会把目标 UUID
     * 保存成已授权状态。成功后中止原工作区的请求与流。普通用户摘要可以保留。新的工作区 DTO 在撤销旧作用域之后
     * 赋值。
     */
    async select(workspaceId: string): Promise<S["WorkspaceDTO"]> {
        const lifetime = this.lifetime.signal;
        const value = parseSchema(
            "WorkspaceDTO",
            await this.json(resolveOperation({ operation: "getWorkspace", params: { workspaceId } }, workspaceId)),
        );
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        this.clearWorkspace();
        this.pruneTables();
        for (const table of this.issuedTables) if (table.scope === lifetime) void this.cleanupTable(table);
        this.workspace = value;
        return value;
    }

    /**
     * 退出先撤销 VeriQ 员工会话，再撤销上游刷新授权并清理本机凭据和旧流；网络失败必须报告且不影响设备身份。
     */
    logout(): Promise<void> {
        return this.serializeAuthentication(async () => {
            try {
                await this.json(resolveOperation({ operation: "logout", data: {} }, this.workspace?.id));
            } finally {
                this.invalidate();
                await this.oauth?.logout();
                await this.session.clearStorageData({ storages: ["cookies"] });
            }
        }, true);
    }

    /**
     * 切换控制平台先取消尚未完成的浏览器授权并终止旧请求，旧宿主不再接受操作，已有认证清理完成后才可替换来源。
     */
    async retire(): Promise<void> {
        this.oauth?.cancel();
        this.retired = true;
        this.invalidate();
        await this.authentication;
    }

    /**
     * 二进制读取必须同时拥有响应流和调用方明确的字节预算，按实际收到的块计数后才合并；缺少响应体不是空文件成功，取消
     * reader 既覆盖上限异常也覆盖正常结束。源码读取使用一 MiB 上限。原始报告证据使用三十二 MiB 上限。
     * 不采用不可信 Content-Length 作为实际长度。空但存在的流可返回零字节，由具体消费者继续判断格式。合并后显式构造
     * Uint8Array，避免把宿主 Buffer 能力暴露出去。网络中断会沿 await read
     * 的原始失败路径退出。finally 取消属于本请求的 reader。调用方仍须检查 HTTP 状态和业务元数据。
     */
    private async bytes(response: Response, maximum: number): Promise<Uint8Array> {
        const reader = response.body?.getReader(),
            parts: Uint8Array[] = [];
        let size = 0;
        if (!reader) throw new Error("DOWNLOAD_BODY_MISSING");
        try {
            while (true) {
                const part = await reader.read();
                if (part.done) break;
                size += part.value.length;
                if (size > maximum) throw new Error("DOWNLOAD_SIZE_LIMIT");
                parts.push(part.value);
            }
        } finally {
            await reader.cancel();
        }
        return new Uint8Array(Buffer.concat(parts));
    }

    /**
     * 原始云端证据先读取当前权限下的制品描述，再通过同一会话下载并检查大小和 SHA256；调用方只能得到宿主内字节，
     * renderer 仍必须经过 native 保存或查看流程。先按 Attempt 获取当前可见的制品列表。只选择
     * ID 相同且状态 AVAILABLE 的条目。记录存在但尚未可用时禁止下载。实际下载路由仍绑定当前工作区。返回长度必须等于描述
     * 中的 sizeBytes。实际 SHA256 必须等于描述中的摘要。
     * 任何变化均拒绝进入原生查看或保存流程。字节与描述一起返回给 main，不经过 renderer。
     */
    async artifact(
        workspaceId: string,
        attemptId: string,
        artifactId: string,
    ): Promise<{ bytes: Uint8Array; artifact: S["ReportArtifactDTO"] }> {
        const lifetime = this.lifetime.signal;
        const metadata = parseSchema(
            "ReportArtifactsDTO",
            await this.cloud({
                operation: "getAttemptArtifacts",
                params: { workspaceId, attemptId },
                query: { page: 1, size: 1, q: artifactId },
            }),
        );
        const artifact = metadata.items.find((item) => item.id === artifactId && item.state === "AVAILABLE");
        if (!artifact) throw new Error("ARTIFACT_UNAVAILABLE");
        const response = await this.response(
            resolveOperation(
                {
                    operation: "downloadAttemptArtifact",
                    params: { workspaceId, attemptId, artifactId },
                },
                this.workspace?.id,
            ),
        );
        if (!response.ok) throw new Error("ARTIFACT_DOWNLOAD_DENIED");
        const bytes = await this.bytes(response, 32 * 1024 * 1024);
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        if (bytes.length !== artifact.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256)
            throw new Error("ARTIFACT_CHANGED");
        return { bytes, artifact };
    }

    /**
     * 报告流必须来自明确的报告操作并绑定当前窗口工作区，宿主只保存流句柄；渲染端通过逐块拉取施加背压，无法提供另一个网
     * 络地址或自选认证请求头。名额计算包含已打开 reader 和尚在等待 HTTP 的请求。随机句柄在首次
     * await 之前登记为 pending。因此四个慢连接也会占满四个有限槽位。保存本次生命周期 signal，不能在响应返回时改读新
     * epoch。会话已切换时先取消迟到响应体，再返回明确失败。空响应或错误 HTTP
     * 状态也取消已有响应体。只有有效流才转移到活动 reader 表。finally 无论成功失败都释放 pending 槽位。
     */
    async openStream(operation: CloudOperation): Promise<string> {
        const resolved = resolveOperation(operation, this.workspace?.id);
        if (resolved.kind !== "stream" || this.streams.size + this.pendingStreams.size >= 4)
            throw new Error("STREAM_OPERATION_DENIED");
        const id = crypto.randomUUID();
        const lifetime = this.lifetime.signal;
        this.pendingStreams.add(id);
        try {
            const response = await this.response(resolved, lifetime).catch((error: unknown) => {
                if (lifetime.aborted) throw new Error("STREAM_SESSION_CHANGED");
                if (isTransientNetworkError(error)) throw new Error("STREAM_TRANSPORT_UNAVAILABLE");
                throw error;
            });
            if (lifetime.aborted) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error("STREAM_SESSION_CHANGED");
            }
            if (!response.ok || !response.body) {
                await response.body?.cancel().catch(() => undefined);
                if (lifetime.aborted) throw new Error("STREAM_SESSION_CHANGED");
                // 流尚未打开时只凭有限 HTTP 状态更新授权，错误正文不进入渲染层，且旧会话拒绝不会撤销新会话。
                const denied = {
                    401: "AUTHENTICATION_REQUIRED",
                    403: "WORKSPACE_FORBIDDEN",
                    404: "RUN_NOT_FOUND",
                    410: "REPORT_EXPIRED",
                } as Record<number, string>;
                if (response.status === 401) this.invalidate();
                if (isTransientGateway(response.status)) throw new Error("STREAM_TRANSPORT_UNAVAILABLE");
                throw new Error(denied[response.status] ?? "STREAM_OPEN_FAILED");
            }
            this.streams.set(id, response.body.getReader());
            return id;
        } finally {
            this.pendingStreams.delete(id);
        }
    }

    /**
     * 拉取只接受本会话创建的活动流标识，每个传输块都有明确上限；流结束后立即删除能力，注销或切换产生的旧标识不允许重新
     * 使用以继续读取旧空间报告。不存在的句柄不能触发新的网络请求。每次 IPC 拉取对应底层一次 read。
     * 当前会话中的网络读取结束时释放句柄，让页面沿已有游标重连；主动关闭或换代后的迟到读回仍拒绝。
     * 单块超过一 MiB 时关闭整条流。返回的是序列化字节块。
     */
    async pullStream(id: string): Promise<{ done: boolean; bytes?: Uint8Array }> {
        const reader = this.streams.get(id);
        if (!reader) throw new Error("STREAM_NOT_FOUND");
        const next = await reader.read().catch(() => undefined);
        if (this.streams.get(id) !== reader) throw new Error("STREAM_NOT_FOUND");
        if (!next || next.done) {
            this.streams.delete(id);
            return { done: true };
        }
        if (next.value.length > 1024 * 1024) {
            await this.closeStream(id);
            throw new Error("STREAM_CHUNK_LIMIT");
        }
        return { done: false, bytes: next.value };
    }

    /**
     * 显式取消报告订阅只作用于该会话拥有的句柄，重复关闭已结束的流保持幂等；底层 reader 被取消后，服务端连接与宿主内存
     * 都不再由失效窗口继续占用。先删除映射，再取消底层 reader。关闭过程中重复调用不会找到第二个句柄。
     * 已经完成或已取消的句柄可以幂等关闭。
     */
    async closeStream(id: string): Promise<void> {
        const reader = this.streams.get(id);
        this.streams.delete(id);
        await reader?.cancel();
    }

    /**
     * 员工或工作区变化立即取消旧请求和流句柄，工作区切换可以保留用户摘要；已撤销句柄不会在新身份下重新生效。
     */
    invalidate(clearUser = true): void {
        this.revokeTables();
        this.tableReceipts = new AbortController();
        if (clearUser) {
            this.user = undefined;
        }
        this.clearWorkspace();
    }

    private clearWorkspace(): void {
        this.lifetime.abort();
        this.lifetime = new AbortController();
        this.pendingStreams.clear();
        for (const id of this.streams.keys()) void this.closeStream(id).catch(() => {});
        this.workspace = undefined;
        this.onInvalidate?.();
    }
}
