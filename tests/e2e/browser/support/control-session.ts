import type { APIRequestContext, APIResponse } from "@playwright/test";

/** Bind CSRF to the response that issued it, including when the browser has since switched users. */
export function issuedCsrf(response: APIResponse) {
    for (const { name, value } of response.headersArray()) {
        if (name.toLowerCase() !== "set-cookie") continue;
        const token = /^veriq_csrf=([^;]+)/.exec(value)?.[1];
        if (token) return token;
    }
    throw new Error("Expected an issued CSRF cookie");
}

export async function installation(response: APIResponse) {
    if (!response.ok()) throw new Error("Setup request failed");
    const { initialized } = await response.json();
    if (typeof initialized !== "boolean") throw new Error("Invalid setup response");
    return { initialized, csrfToken: initialized ? "" : issuedCsrf(response) };
}

export async function currentSession(request: APIRequestContext, existing?: APIResponse) {
    const response = existing ?? (await request.get("/api/v1/me"));
    if (!response.ok()) throw new Error("Session request failed");
    const { accountId, ...profile } = await response.json();
    const { hostname } = new URL(response.url());
    const csrfToken = (await request.storageState()).cookies.find(
        (cookie) => cookie.name === "veriq_csrf" && cookie.domain === hostname && cookie.path === "/",
    )?.value;
    if (!csrfToken || !accountId) throw new Error("Missing browser identity or CSRF cookie");
    return { user: { ...profile, id: accountId }, csrfToken };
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
