/**
 * 本模块提供 Cookie/CSRF 会话下的 /api/v1 传输层，供各功能适配器复用同一凭证边界。写入请求必须同源且不落盘密钥。
 * 仅当前会话的 AUTHENTICATION_REQUIRED 广播过期事件，其他凭证错误仍由调用方展示；非 GET 写入附带当前身份拥有的内存
 * CSRF 令牌。
 */

import { agentFormRequestHeader } from "./agent-form-origin";
import { tracedFetch } from "./traced-fetch";
export { inheritAgentFormSignal, scopeAgentFormSignal } from "./agent-form-origin";
let csrfToken = "";
let sessionOwner = 0;
let authRequest: AbortController | undefined;
let pendingSessionEnd: { owner: number; observedExpiry: boolean } | undefined;

// 只有建立新身份的登录会立即使旧请求失去会话副作用权限；退出完成或当前会话确实失效时再推进代次，确保退出尚未返回期间真
// 实的当前身份失效仍能进入登录页。
function ownsSession(owner: number, signal?: AbortSignal): boolean {
    return owner === sessionOwner && !signal?.aborted;
}
function expireSession(owner: number, code: unknown, signal?: AbortSignal): void {
    // 登记码、服务账号凭证和登录密码错误都不是平台用户会话失效；同时保留原始 ApiError 给请求调用者，只让当前会话的认证
    // 缺失影响全局身份，不能静默吞掉业务错误。
    if (code !== "AUTHENTICATION_REQUIRED" || !ownsSession(owner, signal)) return;
    if (pendingSessionEnd?.owner === owner) {
        // 改密或撤销已提交时，并发请求可能先收到过期通知。让发起页面有机会发布本次业务回执。
        pendingSessionEnd.observedExpiry = true;
        return;
    }
    sessionOwner += 1;
    window.dispatchEvent(new Event("veriq:session-expired"));
}
/**
 * 桌面宿主适配器只替换业务传输而不改变页面的数据契约，Web 默认继续使用同源 Cookie；注入者负责把路径转换为有限操作标识
 * ，真正权限仍由宿主独立验证。
 */
export interface HostTransport {
    /**
     * 共享页面把相对业务路径、方法和正文交给宿主兼容层映射，不能自行选择认证来源或浏览器 Cookie；信号用于丢弃已取消视
     * 图的结果，最终主机仍独立校验有限操作和工作区参数。
     */
    json(
        path: string,
        method: string,
        data?: unknown,
        signal?: AbortSignal,
        headers?: Record<string, string>,
    ): Promise<unknown>;
    /**
     * 报告流以标准 Response 供现有 SSE 解析器消费，但底层数据来自宿主逐块拉取的有限句柄；取消信号必须释放该句柄，不能
     * 把页面取消只实现为忽略后续事件。
     */
    stream(path: string, data: unknown, signal: AbortSignal): Promise<Response>;
    /**
     * 二进制兼容入口只用于宿主明确开放的生成源码，Response 不意味着页面获得通用下载权限；签名包安装和原始证据使用各自
     * 原生入口，不能通过此方法绕过授权确认。
     */
    binary(path: string, signal?: AbortSignal): Promise<Response>;
}
let hostTransport: HostTransport | undefined;
const streamOwners = new WeakMap<Response, { owner: number; signal: AbortSignal }>();
/**
 * 共享视图的宿主传输只允许初始化一次，桌面构建入口在挂载 React 之前安装适配器；普通 Web 入口不会调用此函数，因此现有同
 * 源会话和 CSRF 处理保持不变。
 */
export function installHostTransport(transport: HostTransport): void {
    if (hostTransport) throw new Error("HOST_TRANSPORT_ALREADY_INSTALLED");
    hostTransport = transport;
}
/**
 * 二进制读取沿用服务端当前权限检查和禁止重定向约束，桌面宿主可仅开放生成源码读取；原始证据和签名包的 native 保存入口可
 * 以保持字节不进入渲染进程。
 */
export async function binaryRequest(path: string, signal?: AbortSignal): Promise<Response> {
    if (hostTransport) return hostTransport.binary(path, signal);
    const owner = sessionOwner;
    const response = await tracedFetch("web.api.binary", path, {
        credentials: "same-origin",
        signal,
        redirect: "error",
    });
    // 二进制成功响应不能按 JSON 消费，失败时仅克隆 JSON 错误信封以判断当前会话；原始 Response 原样交还既有下载适配器，
    // 保留其错误处理与字节所有权。
    if (response.status === 401) {
        const body = await response.clone().json();
        expireSession(owner, body.code, signal);
    }
    signal?.throwIfAborted();
    return response;
}

/**
 * 将非 2xx JSON 体映射为带 code/status/requestId 的错误，供 Notice 与适配器统一展示。当前身份的认证缺失才触发全局过期
 * 事件，过时响应和其他凭证错误仍保留原始状态、错误码及请求标识，
 * 供业务调用方按自己的请求所有权处理。
 */
export class ApiError extends Error {
    constructor(
        public code: string,
        message: string,
        public status: number,
        public requestId: string,
    ) {
        super(message);
    }
}
/**
 * 已由 JSON 序列化器生成的正文可直接发送，宿主 IPC 仍接收普通 JSON 对象。
 */
class SerializedJsonBody {
    constructor(readonly text: string) {}
}
export function requestSerialized<T>(path: string, method: string, text: string, signal?: AbortSignal): Promise<T> {
    return request<T>(path, method, new SerializedJsonBody(text), signal);
}
/**
 * 通用 JSON 请求：same-origin Cookie、可选 AbortSignal，成功时刷新内存中的 csrfToken。路径相对 /api/v1；业务适配器应传
 * 入已含 workspaceId 的路径，勿在此层拼接作用域。
 */
export async function request<T>(
    path: string,
    method = "GET",
    data?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
): Promise<T> {
    const requestHeaders = { ...headers, ...agentFormRequestHeader(path, method, signal) };
    if (hostTransport)
        return (await hostTransport.json(
            path,
            method,
            data instanceof SerializedJsonBody ? JSON.parse(data.text) : data,
            signal,
            requestHeaders,
        )) as T;
    const endsOwnSessions = method === "POST" && ["/account/password", "/account/sessions/revoke"].includes(path);
    const changesCookie = endsOwnSessions || (method === "POST" && ["/auth/login", "/auth/logout"].includes(path));
    let authentication: AbortController | undefined;
    if (changesCookie) {
        // 浏览器在 fetch 返回前就可能应用 Set-Cookie，因此不能仅在解析正文后检查代次；先取消旧认证请求，再发新请求，以
        // 阻止旧退出响应随后清除新登录的同名 Cookie。
        authRequest?.abort();
        authentication = new AbortController();
        authRequest = authentication;
        if (path === "/auth/login") sessionOwner += 1;
    }
    const active = authentication
        ? signal
            ? AbortSignal.any([signal, authentication.signal])
            : authentication.signal
        : signal;
    // 保留已提交的创建回执供同一账号补偿关闭，独立超时限制卸载后视图和源正文等待回执的时间。
    const sample = data && typeof data === "object" && "samplePage" in data ? data.samplePage : undefined;
    const retainCreate =
        method === "POST" &&
        (/^\/workspaces\/[^/]+\/table-queries$/.test(path) ||
            (path.endsWith("/http-preview") && !!sample && typeof sample === "object" && !("id" in sample)));
    if (retainCreate) active?.throwIfAborted();
    const owner = sessionOwner;
    const sessionEnd = endsOwnSessions
        ? { owner, observedExpiry: pendingSessionEnd?.owner === owner && pendingSessionEnd.observedExpiry }
        : undefined;
    if (sessionEnd) pendingSessionEnd = sessionEnd;
    try {
        const response = await tracedFetch("web.api.json", path, {
            method,
            credentials: "same-origin",
            signal: retainCreate ? AbortSignal.timeout(60_000) : active,
            headers: {
                ...requestHeaders,
                "Content-Type": "application/json",
                ...(method !== "GET" ? { "X-CSRF-Token": csrfToken } : {}),
            },
            ...(data === undefined
                ? {}
                : { body: data instanceof SerializedJsonBody ? data.text : JSON.stringify(data) }),
        });
        const empty =
            response.status === 204 && method === "DELETE" && /^\/workspaces\/[^/]+\/table-queries\/[^/]+$/.test(path);
        const body = empty ? {} : await response.json();
        if (!retainCreate || !response.ok) active?.throwIfAborted();
        if (retainCreate && response.ok && owner !== sessionOwner)
            throw new DOMException("Session changed", "AbortError");
        if (response.status === 401) expireSession(owner, body.code, active);
        if (!response.ok) throw new ApiError(body.code, body.message, response.status, body.requestId);
        if (ownsSession(owner, active) && typeof body.data?.csrfToken === "string") csrfToken = body.data.csrfToken;
        if (changesCookie && path !== "/auth/login" && ownsSession(owner, active)) sessionOwner += 1;
        return body.data as T;
    } finally {
        if (sessionEnd && pendingSessionEnd === sessionEnd) {
            pendingSessionEnd = undefined;
            // 收到成功回执后发起页面主动刷新身份。请求失败时补发此前已确认的真实过期事件，防止旧身份继续停留。
            if (sessionEnd.observedExpiry) expireSession(owner, "AUTHENTICATION_REQUIRED");
        }
        // 旧请求结束时只释放属于自己的控制器，不能擦除较新登录或退出的取消句柄；已完成请求的 Cookie 事实不能通过代次检
        // 查撤回，相关头部顺序仍须真实浏览器验收。
        if (authentication && authRequest === authentication) authRequest = undefined;
    }
}
/**
 * POST 流式传输：附带 CSRF，返回原始 Response 供 SSE 解析，失败时同样抛出 ApiError。调用方负责取消 reader 与释放锁。
 * CloudReportAdapter.subscribe 用其拉取 runs/.../events/stream，禁止缓冲整包到内存。
 */
export async function streamRequest(path: string, data: unknown, signal: AbortSignal) {
    if (hostTransport) return hostTransport.stream(path, data, signal);
    const owner = sessionOwner;
    const response = await tracedFetch("web.api.stream", path, {
        method: "POST",
        credentials: "same-origin",
        signal,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(data),
    });
    if (!response.ok) {
        const body = await response.json().catch((error: unknown) => {
            if (![502, 503, 504].includes(response.status)) throw error;
            return { code: "STREAM_TRANSPORT_UNAVAILABLE", message: "Stream temporarily unavailable", requestId: "" };
        });
        signal.throwIfAborted();
        if (response.status === 401) expireSession(owner, body.code, signal);
        throw new ApiError(body.code, body.message, response.status, body.requestId);
    }
    signal.throwIfAborted();
    streamOwners.set(response, { owner, signal });
    return response;
}

// 重连等待随订阅取消而结束，计时到期和取消都会清除定时器并移除监听器，避免留下待处理回调。
export function waitForStreamRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        function finish() {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
        }
        const timer = setTimeout(finish, milliseconds);
        signal.addEventListener("abort", finish, { once: true });
    });
}

/**
 * HTTP200 后的真实 SSE authorization 帧仍属于最初请求，只有明确 AUTHENTICATION_REQUIRED 且所有权仍有效才失效会话；报告
 * 保留期到期是410领域终态，工作区权限变化是403，二者都
 * 不能退出正常用户。
 */
export function streamAuthorizationError(response: Response, payload: unknown): ApiError {
    const code =
        payload !== null && typeof payload === "object" && "code" in payload && typeof payload.code === "string"
            ? payload.code
            : "REPORT_ACCESS_CHANGED";
    const owner = streamOwners.get(response);
    if (code === "AUTHENTICATION_REQUIRED" && owner) expireSession(owner.owner, code, owner.signal);
    const status = code === "REPORT_EXPIRED" ? 410 : code === "AUTHENTICATION_REQUIRED" ? 401 : 403;
    const message =
        code === "REPORT_EXPIRED"
            ? "Report has expired."
            : code === "AUTHENTICATION_REQUIRED"
              ? "Please sign in"
              : "Report access changed. Reload after signing in or confirming Workspace access.";
    return new ApiError(code, message, status, response.headers.get("X-Request-ID") ?? "");
}
