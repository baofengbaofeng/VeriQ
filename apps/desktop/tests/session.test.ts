import { employeeAuthorization } from "./support/employee-authorization";
import assert from "node:assert/strict";
import test from "node:test";
import type { Session } from "electron";
import { HostHttpError, HostSession } from "../src/main/session.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const operation = {
    operation: "streamRunReport" as const,
    params: { workspaceId, runId },
    data: {},
};

/**
 * 宿主网络边界在单测中只替换 Electron 的 fetch 与清理方法，返回标准 Response 和真实 ReadableStream；延迟响应由测试显式
 * 释放，以确定覆盖并发请求与会话切换发生的准确先后顺序。
 */
function fixture() {
    const pending: ((response: Response) => void)[] = [];
    const session = {
        fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
        clearStorageData: async () => {},
    } as Pick<Session, "fetch" | "clearStorageData">;
    const host = new HostSession(session, "https://platform.example", undefined, employeeAuthorization());
    host.workspace = { id: workspaceId, key: "unit", name: "Unit", role: "OWNER", archived: false };
    return { host, pending };
}

/**
 * 尚未返回响应头的订阅同样占用四条流的预算，第五条必须在发出网络请求前拒绝；释放任一实际 reader 后允许新订阅，避免仅统
 * 计已建立连接而放大并发资源占用。
 */
test("pending report streams reserve the same four-slot budget", async () => {
    const { host, pending } = fixture();
    const opened = Array.from({ length: 4 }, () => host.openStream(operation));
    const rejected = assert.rejects(host.openStream(operation), /STREAM_OPERATION_DENIED/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const resolve of pending) resolve(new Response("data: report\n\n"));
    await rejected;
    const ids = await Promise.all(opened);
    assert.equal(pending.length, 4);
    await host.closeStream(ids[0]!);
    const replacement = host.openStream(operation);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending.at(-1)!(new Response("data: replacement\n\n"));
    await host.closeStream(await replacement);
    for (const id of ids.slice(1)) await host.closeStream(id);
});

/**
 * 网络层可能已经完成响应头而取消信号尚未传播到 reader，会话失效必须再次检查订阅所属代次；旧响应体需要被实际取消，不能
 * 重新登记为新会话可读取的报告流。
 */
test("a late stream response cannot survive session invalidation", async () => {
    const { host, pending } = fixture();
    let cancelled = false;
    const stream = host.openStream(operation);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(stream, /STREAM_SESSION_CHANGED/);
    host.invalidate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(
        new Response(
            new ReadableStream({
                cancel() {
                    cancelled = true;
                },
            }),
        ),
    );
    await rejected;
    assert.equal(cancelled, true);
});

test("a late JSON authentication failure cannot invalidate the newly signed-in workspace", async () => {
    const { host, pending } = fixture();
    const old = host.cloud({ operation: "getAccount" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(old, /HOST_SESSION_CHANGED/);
    const workspace = host.workspace;
    host.invalidate();
    const newUser = {
        user: { id: runId, email: "next@example.com", displayName: "Next", disabled: false },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    host.user = newUser;
    host.workspace = workspace;
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(Response.json({ code: "AUTHENTICATION_REQUIRED" }, { status: 401 }));
    await rejected;
    assert.equal(host.user, newUser);
    assert.equal(host.workspace, workspace);
});

test("a late successful JSON response is withheld after a workspace change", async () => {
    const { host, pending } = fixture();
    const list = host.cloud({ operation: "listProviders", params: { workspaceId } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(list, /HOST_SESSION_CHANGED/);
    host.invalidate(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(Response.json({ data: { items: [{ id: runId }] } }));
    await rejected;
});

test("successful account replacement retires outstanding workspace requests", async () => {
    const { host, pending } = fixture();
    const previous = {
        user: { id: workspaceId, email: "old@example.com", displayName: "Old", disabled: false },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    host.user = previous;
    const old = host.cloud({ operation: "listProviders", params: { workspaceId } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(old, /HOST_SESSION_CHANGED/);
    const next = host.login();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[1]!(
        Response.json({
            data: {
                user: { id: runId, email: "next@example.com", displayName: "Next", disabled: false },
                expiresAt: previous.expiresAt,
                csrfToken: "new-session",
            },
        }),
    );
    assert.equal((await next).user.id, runId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(Response.json({ data: { items: [] } }));
    await rejected;
    assert.equal(host.workspace, undefined);
});

test("a signed-in replacement starts only after the older logout has cleared cookies", async () => {
    const { host, pending } = fixture();
    const logout = host.logout();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const login = host.login();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pending.length, 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(Response.json({ data: {} }));
    await logout;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[1]!(
        Response.json({
            data: {
                user: { id: runId, email: "next@example.com", displayName: "Next", disabled: false },
                expiresAt: "2030-01-01T00:00:00Z",
                csrfToken: "new-session",
            },
        }),
    );
    assert.equal((await login).user.id, runId);
    assert.equal(host.user?.user.id, runId);
});

test("archive keeps the workspace selected and publishes its committed read-only state", async () => {
    const { host, pending } = fixture();
    const before = host.workspace;
    const archive = host.cloud({ operation: "archiveWorkspace", params: { workspaceId } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(host.workspace?.archived, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(Response.json({ data: {} }));
    assert.deepEqual(await archive, {});
    assert.deepEqual(host.workspace, { ...before, archived: true });
});

test("replacing the control origin drains old authentication and refuses new requests on the old host", async () => {
    const { host, pending } = fixture();
    const logout = assert.rejects(host.logout(), /HOST_SESSION_CHANGED/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const retired = host.retire();
    const lateLogout = assert.rejects(host.logout(), /HOST_SESSION_CHANGED/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(Response.json({ data: {} }));
    await Promise.all([logout, retired, lateLogout]);
    assert.equal(pending.length, 1);
    assert.equal(host.workspace, undefined);
});

/**
 * 设备码无效并不能撤销员工的普通 Cookie 会话，只有普通鉴权失效才清除宿主用户与工作区；这里把两种真实 HTTP 状态相同而领
 * 域错误不同的响应分别送入统一 JSON 处理路径。
 */
test("enrollment rejection preserves ordinary authentication but session rejection clears it", async () => {
    const { host, pending } = fixture();
    host.user = {
        user: { id: runId, email: "unit@example.com", displayName: "Unit", disabled: false },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    const original = host.user;
    const first = host.cloud({ operation: "getAccount" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[0]!(Response.json({ code: "ENROLLMENT_INVALID" }, { status: 401 }));
    await assert.rejects(first, (error) => {
        assert.ok(error instanceof HostHttpError);
        assert.equal(error.status, 401);
        assert.equal(error.code, "ENROLLMENT_INVALID");
        return true;
    });
    assert.equal(host.user, original);
    assert.equal(host.workspace?.id, workspaceId);
    const second = host.cloud({ operation: "getAccount" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending[1]!(Response.json({ code: "SESSION_EXPIRED" }, { status: 401 }));
    await assert.rejects(second, /SESSION_EXPIRED/);
    assert.equal(host.user, undefined);
    assert.equal(host.workspace, undefined);
});

/**
 * 普通登出必须实际发送共享契约要求的空 JSON 对象，成功后才完成服务器撤销路径；不允许仅清空本地用户摘要就当作退出成功，
 * 同时网络失败也必须无条件清理宿主 Cookie 与旧作用域。
 */
test("logout sends canonical empty JSON and always clears the ordinary session", async () => {
    let requests = 0;
    let cleared = 0;
    let unavailable = false;
    const host = new HostSession(
        {
            fetch: async (_url, init) => {
                requests++;
                assert.equal(init?.method, "POST");
                assert.equal(init?.body, "{}");
                if (unavailable) throw new Error("CONTROL_OFFLINE");
                return Response.json({ data: {} });
            },
            clearStorageData: async () => {
                cleared++;
            },
        },
        "https://platform.example",
        undefined,
        employeeAuthorization(),
    );
    await host.logout();
    assert.equal(requests, 1);
    assert.equal(cleared, 1);
    unavailable = true;
    await assert.rejects(host.logout(), /CONTROL_OFFLINE/);
    assert.equal(requests, 2);
    assert.equal(cleared, 2);
});

/**
 * 历史路由经真实宿主及策略绑定当前所选工作区，另一工作区的同形请求必须在触碰网络前被拒绝，响应仍使用原有数据封套。
 */
test("employee cloud transport reads conversation history only through the selected workspace", async () => {
    const { host, pending } = fixture();
    const request = { operation: "listAgentTurns" as const, params: { workspaceId, sessionId: runId } };
    const read = host.cloud(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(
        host.cloud({ ...request, params: { ...request.params, workspaceId: runId } }),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
    try {
        assert.equal(pending.length, 1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        pending[0]!(Response.json({ data: { items: [], nextCursor: null } }));
        assert.deepEqual(await read, { items: [], nextCursor: null });
        await rejected;
    } finally {
        // 在白名单尚未接入的 RED 路径上消费对原始请求的拒绝，保持测试失败归因于预期的宿主策略。
        await Promise.allSettled([read, rejected]);
    }
});

/**
 * 报告 HTTP 尚未切换为事件流时仍可拒绝访问，宿主仅向报告卡传递稳定代号并释放失败响应和订阅名额。
 */
test("opening reports preserves access-loss status without exposing response content", async () => {
    for (const [status, code] of [
        [401, "AUTHENTICATION_REQUIRED"],
        [403, "WORKSPACE_FORBIDDEN"],
        [404, "RUN_NOT_FOUND"],
        [410, "REPORT_EXPIRED"],
    ] as const) {
        const { host, pending } = fixture();
        let cancelled = false;
        const error = assert.rejects(host.openStream(operation), { message: code });
        await new Promise<void>((resolve) => setImmediate(resolve));
        pending[0]!(
            new Response(
                new ReadableStream({
                    cancel() {
                        cancelled = true;
                    },
                }),
                { status },
            ),
        );
        await error;
        assert.equal(cancelled, true);
        assert.equal(host.workspace?.id, status === 401 ? undefined : workspaceId);
    }
});
