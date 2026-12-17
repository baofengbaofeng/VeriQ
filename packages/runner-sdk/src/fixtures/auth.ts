import { isAllowedOrigin } from "@veriq/contracts";
/**
 * This file provides business authentication fixture helpers: assembles authorization headers and completes login
 * verification of a pinned identity on the page or request, dedicated to the auth path (CANCELLED).
 */

import { request, type APIRequestContext, type BrowserContext, type Route } from "@playwright/test";
import { createHash } from "node:crypto";
import { canonicalBytes, resolvePointer, type FixtureIdentityV1, type JsonValue } from "@veriq/contracts";
import type { LifecycleContext, FixtureServiceContext } from "../register-case.js";
import { authorizedURL } from "../request-origin.js";
import { authenticateBrowserLogin } from "./browser-login.js";
const headers = new WeakMap<BrowserContext, { origin: string; token: string }>();
/**
 * Public function businessHeaders assembles business request headers from authentication material: does not write
 * secrets back into ordinary log fields (businessHeaders/CANCELLED).
 */
export function businessHeaders(context: BrowserContext, url: string): Record<string, string> {
    const value = headers.get(context);
    return value && new URL(url).origin === value.origin ? { authorization: `Bearer ${value.token}` } : {};
}
/**
 * Business and fixtures share the frozen identity check; only after both the version and content hash match is its
 * execution branch allowed to touch the pinned credential.
 */
function pinnedAdapter(context: FixtureServiceContext, identity: FixtureIdentityV1) {
    const { execution, signal } = context;
    if (signal.aborted) throw new Error("CANCELLED");
    const adapter = execution.authAdapters?.find((a) => a.versionId === identity.authAdapterVersionId);
    if (!adapter || adapter.workspaceId !== execution.workspaceId) throw new Error("AUTH_ADAPTER_REQUIRED");
    if (createHash("sha256").update(canonicalBytes(adapter.configuration)).digest("hex") !== adapter.contentHash)
        throw new Error("AUTH_ADAPTER_HASH_MISMATCH");
    if (
        !execution.secretVersions.some(
            (s) => s.secretRef === identity.secretRef && s.versionId === identity.secretVersionId,
        )
    )
        throw new Error("SECRET_VERSION_MISMATCH");
    return adapter.configuration;
}
/**
 * Public function authenticatedRequest issues a business request in an authenticated context: preserves the status
 * code on failure without leaking the token (authenticatedRequest/CANCELLED).
 */
export async function authenticatedRequest(
    context: FixtureServiceContext,
    identity: FixtureIdentityV1,
    base: string,
): Promise<{
    client: APIRequestContext;
    identityId: string;
    dispose: () => Promise<void>;
    token?: string;
}> {
    const { execution, signal } = context;
    const config = pinnedAdapter(context, identity);
    if (config.kind === "BROWSER_SSO") throw new Error("SSO_FLOW_INVALID");
    if (!context.credentials) throw new Error("CREDENTIAL_PROVIDER_REQUIRED");
    const identityURL = authorizedURL(config.identityPath, base, execution.environment.allowedOrigins).href;
    const loginURL =
        config.kind === "HTTP_SESSION"
            ? authorizedURL(config.loginPath, base, execution.environment.allowedOrigins).href
            : undefined;
    const secret = await context.credentials.resolve(
        {
            workspaceId: execution.workspaceId,
            secretRef: identity.secretRef,
            versionId: identity.secretVersionId,
        },
        signal,
    );
    context.protect?.(secret);
    if (signal.aborted) throw new Error("CANCELLED");
    let token: string | undefined;
    if (config.kind === "HTTP_BEARER") {
        if (
            !secret ||
            typeof secret !== "object" ||
            Array.isArray(secret) ||
            typeof secret.token !== "string" ||
            !secret.token ||
            /[\r\n]/u.test(secret.token)
        )
            throw new Error("CREDENTIAL_SHAPE_INVALID");
        token = secret.token;
    }
    const client = await request.newContext({
        ...(token ? { extraHTTPHeaders: { authorization: `Bearer ${token}` } } : {}),
    });
    const abort = () => {
        void client.dispose().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    const dispose = async () => {
        signal.removeEventListener("abort", abort);
        await client.dispose();
    };
    try {
        if (loginURL) {
            const login = await client.post(loginURL, {
                data: secret,
                maxRedirects: 0,
                maxRetries: 0,
                timeout: 15000,
            });
            try {
                if (!login.ok()) throw new Error("AUTHENTICATION_FAILED");
            } finally {
                await login.dispose();
            }
        }
        const response = await client.get(identityURL, {
            maxRedirects: 0,
            maxRetries: 0,
            timeout: 15000,
        });
        let identityId: string;
        try {
            if (!response.ok()) throw new Error("AUTHENTICATION_FAILED");
            const found = resolvePointer((await response.json()) as JsonValue, config.identityPointer);
            if (
                !found.present ||
                typeof found.value !== "string" ||
                !identity.allowedIdentityIds?.includes(found.value)
            )
                throw new Error("IDENTITY_NOT_ALLOWED");
            identityId = found.value;
        } finally {
            await response.dispose();
        }
        const state = await client.storageState();
        context.protect?.(state as unknown as JsonValue);
        return { client, identityId, dispose, ...(token ? { token } : {}) };
    } catch {
        await dispose();
        throw new Error(signal.aborted ? "CANCELLED" : "AUTHENTICATION_FAILED");
    }
}
/**
 * Public function authenticateBusiness completes business login according to the lifecycle provider: verifies the
 * returned identityId is non-empty and within the allowed set.
 */
export async function authenticateBusiness(
    context: LifecycleContext,
): Promise<{ identityId: string; dispose: () => Promise<void> }> {
    const role = context.execution.environment.roles.find((r) => r.roleKey === context.execution.roleKey);
    if (!role) throw new Error("ROLE_NOT_FOUND");
    const config = pinnedAdapter(context, role);
    if (config.kind === "BROWSER_SSO") return authenticateBrowserLogin(context, role, config);
    const base = context.execution.environment.apiBaseURL;
    const authenticated = await authenticatedRequest(context, role, base);
    const browser = context.page.context();
    let route: ((route: Route) => Promise<void>) | undefined;
    try {
        if (authenticated.token) {
            headers.set(browser, {
                origin: new URL(base).origin,
                token: authenticated.token,
            });
            route = async (r) => {
                try {
                    const url = r.request().url();
                    if (!isAllowedOrigin(context.execution.environment.allowedOrigins, new URL(url).origin)) {
                        await r.abort();
                        return;
                    }
                    const auth = businessHeaders(browser, url);
                    if (!auth.authorization) {
                        await r.continue();
                        return;
                    }
                    // Authentication requests fetch and deliver responses hop by hop, disabling automatic redirects.
                    // If route.continue injects authentication headers, the headers travel with redirects.
                    const response = await r.fetch({
                        headers: { ...r.request().headers(), ...auth },
                        maxRedirects: 0,
                        maxRetries: 0,
                    });
                    try {
                        await r.fulfill({ response });
                    } finally {
                        await response.dispose();
                    }
                } catch {
                    // Playwright transport errors may contain authentication headers; when the page is still open,
                    // convert the exception to a request failure to avoid propagating the original exception.
                    // When the page is still open and the abort fails, throw only a fixed error code.
                    if (!context.page.isClosed()) {
                        try {
                            await r.abort("failed");
                        } catch {
                            if (!context.page.isClosed()) throw new Error("AUTHENTICATED_REQUEST_ABORT_FAILED");
                        }
                    }
                }
            };
            await browser.route("**/*", route);
        } else {
            const cookies = (await authenticated.client.storageState()).cookies;
            const host = new URL(base).hostname;
            if (cookies.some((c) => c.domain.replace(/^\./u, "") !== host))
                throw new Error("COOKIE_ORIGIN_NOT_ALLOWED");
            await browser.addCookies(cookies);
        }
        return {
            identityId: authenticated.identityId,
            dispose: async () => {
                headers.delete(browser);
                if (context.page.isClosed()) return;
                if (route) await browser.unroute("**/*", route);
                else await browser.clearCookies({ domain: new URL(base).hostname });
            },
        };
    } finally {
        await authenticated.dispose();
    }
}
