import { randomUUID } from "node:crypto";
import type { APIRequestContext, APIResponse } from "@playwright/test";

type Reply = Pick<APIResponse, "status" | "json" | "headers">;
export type SessionHeaders = { Origin: string; "X-CSRF-Token": string };
type WorkspaceInput = { key: string; name: string; requestId?: string };
type RenameInput = { name: string; expectedRevision: number; requestId?: string };

function object(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function uuid(value: unknown): value is string {
    return typeof value === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
}

function text(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function integer(value: unknown, minimum: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

/**
 * Never attach request headers, credentials or raw error bodies to a failed fixture assertion.
 */
async function body(response: Reply, status: number) {
    if (response.status() !== status) throw new Error(`Expected HTTP ${status}, received HTTP ${response.status()}`);
    const value: unknown = await response.json().catch(() => {
        throw new Error("Unreadable control response");
    });
    if (!object(value)) throw new Error("Expected a control response object");
    return value;
}

export async function expectFailure(response: Reply, status: number, code: string) {
    const error = await body(response, status);
    if (
        status < 400 ||
        status > 599 ||
        error.code !== code ||
        error.requestId !== response.headers()["x-request-id"] ||
        !uuid(error.requestId) ||
        !text(error.message) ||
        !object(error.details) ||
        !integer(error.retryAfterMs, 0)
    ) {
        throw new Error(`Expected control error ${code} with request ID and retry metadata`);
    }
}

/**
 * Bind CSRF to the response that issued it, including when the browser has since switched users.
 */
function issuedCsrf(response: APIResponse) {
    for (const { name, value } of response.headersArray()) {
        if (name.toLowerCase() !== "set-cookie") continue;
        const token = /^veriq_csrf=([^;]+)/.exec(value)?.[1];
        if (token) return token;
    }
    throw new Error("Expected an issued CSRF cookie");
}

export async function installation(response: APIResponse) {
    const { initialized } = await body(response, 200);
    if (typeof initialized !== "boolean") throw new Error("Invalid setup response");
    return { initialized, csrfToken: initialized ? "" : issuedCsrf(response) };
}

function workspace(value: unknown) {
    if (!object(value)) throw new Error("Expected a workspace");
    const { workspaceId, key, name, role, revision, permissions, createdAt } = value;
    if (
        !uuid(workspaceId) ||
        !text(key) ||
        !text(name) ||
        !text(role) ||
        !integer(revision, 1) ||
        !Array.isArray(permissions) ||
        !permissions.every(text) ||
        !text(createdAt)
    ) {
        throw new Error("Invalid workspace response");
    }
    return { workspaceId, key, name, role, revision, permissions, createdAt };
}

export function workspacePage(value: unknown) {
    if (!object(value)) throw new Error("Expected a workspace page");
    const { page, size, total, items } = value;
    if (!integer(page, 1) || !integer(size, 1) || size > 100 || !integer(total, 0) || !Array.isArray(items)) {
        throw new Error("Invalid workspace page");
    }
    return { page, size, total, items: items.map(workspace), totalPages: Math.ceil(total / size) };
}

export async function workspaceDirectory(
    request: APIRequestContext,
    params: { page: number; size: number; q?: string },
) {
    const response = await request.get("/api/v1/workspaces", { params });
    const result = workspacePage(await body(response, 200));
    if (result.page !== params.page || result.size !== params.size) throw new Error("Unexpected workspace page");
    return result;
}

export async function workspaceResponse(response: Reply) {
    return workspace(await body(response, 200));
}

/**
 * Reuse the caller's ID on explicit replay. Independent writes always get distinct IDs.
 */
export function submitWorkspace(
    request: APIRequestContext,
    headers: SessionHeaders,
    input: WorkspaceInput | (RenameInput & { workspaceId: string }),
) {
    const { name, requestId = randomUUID() } = input;
    if ("workspaceId" in input) {
        return request.patch("/api/v1/workspaces/" + encodeURIComponent(input.workspaceId), {
            headers,
            data: { name, expectedRevision: input.expectedRevision, requestId },
        });
    }
    return request.post("/api/v1/workspaces", { headers, data: { key: input.key, name, requestId } });
}

export async function createWorkspace(request: APIRequestContext, headers: SessionHeaders, input: WorkspaceInput) {
    const { key, name } = input;
    const result = await workspaceResponse(await submitWorkspace(request, headers, input));
    if (result.key !== key || result.name !== name.trim() || result.revision !== 1 || result.role !== "OWNER") {
        throw new Error("Workspace creation receipt does not match the request");
    }
    return result;
}

export async function renameWorkspace(
    request: APIRequestContext,
    headers: SessionHeaders,
    workspaceId: string,
    input: RenameInput,
) {
    const { name, expectedRevision } = input;
    const result = await workspaceResponse(await submitWorkspace(request, headers, { ...input, workspaceId }));
    if (result.workspaceId !== workspaceId || result.name !== name.trim() || result.revision !== expectedRevision + 1) {
        throw new Error("Workspace rename receipt does not match the request");
    }
    return result;
}

async function session(response: APIResponse, csrfToken: string | undefined) {
    const { accountId, email, displayName, systemAdmin, createdAt, expiresAt, workspaces } = await body(response, 200);
    if (
        !uuid(accountId) ||
        !text(email) ||
        !text(displayName) ||
        typeof systemAdmin !== "boolean" ||
        !text(createdAt) ||
        !text(expiresAt) ||
        !Array.isArray(workspaces) ||
        !csrfToken
    ) {
        throw new Error("Invalid browser identity or missing CSRF cookie");
    }
    const user = {
        accountId,
        email,
        displayName,
        systemAdmin,
        createdAt,
        expiresAt,
        workspaces: workspaces.map(workspace),
    };
    const headers: SessionHeaders = { Origin: new URL(response.url()).origin, "X-CSRF-Token": csrfToken };
    return { user, headers };
}

export async function currentSession(request: APIRequestContext, existing?: APIResponse) {
    const response = existing ?? (await request.get("/api/v1/me"));
    const { hostname } = new URL(response.url());
    const csrfToken = (await request.storageState()).cookies.find(
        (cookie) => cookie.name === "veriq_csrf" && cookie.domain === hostname && cookie.path === "/",
    )?.value;
    return session(response, csrfToken);
}

export async function loginSession(
    request: APIRequestContext,
    origin: string,
    data: { email: string; password: string },
) {
    const response = await request.post("/api/v1/login", { headers: { Origin: origin }, data, maxRedirects: 0 });
    if (response.status() !== 200) throw new Error(`Login returned HTTP ${response.status()}`);
    const result = await session(response, issuedCsrf(response));
    if (result.user.email !== data.email.trim().toLowerCase()) throw new Error("Unexpected signed-in employee");
    return result;
}

export function identityFixture(user: {
    id: string;
    email: string;
    displayName?: string;
    systemAdmin?: boolean;
    createdAt?: string;
}) {
    return {
        accountId: user.id,
        email: user.email,
        displayName: user.displayName ?? user.email,
        systemAdmin: user.systemAdmin ?? false,
        createdAt: user.createdAt ?? "2026-01-01T00:00:00Z",
        expiresAt: "2099-01-01T00:00:00Z",
        workspaces: [],
    };
}
