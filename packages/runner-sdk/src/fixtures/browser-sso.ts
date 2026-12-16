import { isAllowedOrigin } from "@veriq/contracts";
/**
 * The business site initiates the fixed browser SSO entry, and after the native form completes login, reads the
 * already-pinned identity endpoint in the same Context.
 * Authentication evidence records only the stage, result, and time; browser exceptions and login material do not
 * cross this module's public interface.
 */
import type { ElementHandle, Page } from "@playwright/test";
import { resolvePointer, type BrowserSsoAuthConfigV1, type FixtureIdentityV1, type JsonValue } from "@veriq/contracts";
import { authorizedURL } from "../request-origin.js";
import type { LifecycleContext } from "../register-case.js";
import { guardSsoPage } from "./sso-boundary.js";
import { identityTimeoutMs } from "./sso-lineage.js";

const authErrors = new Set([
    "CANCELLED",
    "CREDENTIAL_PROVIDER_REQUIRED",
    "CREDENTIAL_SHAPE_INVALID",
    "IDENTITY_NOT_ALLOWED",
    "SSO_AUTHENTICATION_FAILED",
    "SSO_CHALLENGE_REQUIRED",
    "SSO_FLOW_INVALID",
    "SSO_ORIGIN_NOT_ALLOWED",
    "SSO_SCOPE_UNAVAILABLE",
]);

/**
 * Saves validated element handles without relocating, preventing test credentials from being filled into another
 * same-named login form after the page changes address.
 */
async function loginControls(page: Page, config: BrowserSsoAuthConfigV1, target: string) {
    const locators = [
        page.getByLabel(config.usernameLabel, { exact: true }),
        page.getByLabel(config.passwordLabel, { exact: true }),
        page.getByRole("button", { name: config.submitName, exact: true }),
    ] as const;
    const handles: ElementHandle<HTMLElement | SVGElement>[] = [];
    try {
        for (const locator of locators) handles.push(await locator.elementHandle({ timeout: 10000 }));
        const [username, password, submit] = handles;
        if (!username || !password || !submit) throw new Error("SSO_CHALLENGE_REQUIRED");
        const matches = await submit.evaluate(
            (node, fields) => {
                if (!(node instanceof HTMLButtonElement || node instanceof HTMLInputElement)) return false;
                const form = node.form;
                if (!form || node.type !== "submit") return false;
                if (!(fields.username instanceof HTMLInputElement && fields.password instanceof HTMLInputElement))
                    return false;
                const override = (name: string, fallback: string) => node.getAttribute(name) ?? fallback;
                return (
                    fields.username !== fields.password &&
                    fields.username.form === form &&
                    fields.password.form === form &&
                    ["text", "email", "tel"].includes(fields.username.type) &&
                    fields.password.type === "password" &&
                    ["", "_self"].includes(override("formtarget", form.target)) &&
                    override("formmethod", form.method).toLowerCase() === "post" &&
                    new URL(override("formaction", form.action), document.baseURI).href === fields.target
                );
            },
            { username, password, target },
        );
        if (!matches) throw new Error("SSO_FLOW_INVALID");
        return { username, password, submit, handles };
    } catch (error) {
        await Promise.allSettled(handles.map((handle) => handle.dispose()));
        if (error instanceof Error && authErrors.has(error.message)) throw error;
        throw new Error("SSO_CHALLENGE_REQUIRED");
    }
}

/**
 * Login credentials are read only after confirming the current identity provider and native form; unverified
 * redirects or callbacks are not allowed to enter the business test.
 */
export async function authenticateBrowserSso(
    context: LifecycleContext,
    identity: FixtureIdentityV1,
    config: BrowserSsoAuthConfigV1,
): Promise<{ identityId: string; dispose: () => Promise<void> }> {
    const { execution, page, signal } = context;
    const environment = execution.environment;
    const browser = page.context();
    const allowed = environment.allowedOrigins;
    const idp = new URL(config.idpOrigin);
    const app = new URL(environment.baseURL).origin;
    const api = new URL(environment.apiBaseURL).origin;
    if (
        idp.protocol !== "https:" ||
        config.idpOrigin !== idp.origin ||
        idp.origin === app ||
        idp.origin === api ||
        ![idp.origin, app, api].every((origin) => isAllowedOrigin(allowed, origin)) ||
        !identity.allowedIdentityIds?.length
    )
        throw new Error("SSO_ORIGIN_NOT_ALLOWED");
    const entry = authorizedURL(config.entryPath, app, allowed);
    const target = authorizedURL(config.idpSubmitPath, idp.origin, allowed);
    const identityUrl = authorizedURL(config.identityPath, api, allowed);
    if (identityUrl.hash) throw new Error("SSO_FLOW_INVALID");
    const initialState = await browser.storageState();
    if (
        page.url() !== "about:blank" ||
        browser.pages().length !== 1 ||
        initialState.cookies.length ||
        initialState.origins.length
    )
        throw new Error("SSO_SCOPE_UNAVAILABLE");

    let boundary: Awaited<ReturnType<typeof guardSsoPage>>;
    try {
        boundary = await guardSsoPage(
            page,
            { app, api, idp: idp.origin, submitPath: target.pathname, callbackPath: config.callbackPath },
            context.onSsoOriginDenied ?? (() => {}),
            (value) => context.protect?.(value),
        );
    } catch {
        throw new Error("SSO_SCOPE_UNAVAILABLE");
    }

    let rejectAbort: (error: Error) => void = () => {};
    const cancelled = new Promise<never>((_, reject) => {
        rejectAbort = reject;
    });
    const stop = () => {
        boundary.stop();
        rejectAbort(new Error("CANCELLED"));
    };
    // Playwright navigation cannot receive the authentication signal; when the signal fires, first revoke network
    // permission, then let the existing lifecycle close the entire context.
    signal.addEventListener("abort", stop, { once: true });
    async function login() {
        if (signal.aborted) throw new Error("CANCELLED");
        await page.goto(entry.href, { waitUntil: "domcontentloaded", timeout: 15000 });
        await page.waitForURL((url) => url.origin === idp.origin && url.pathname === config.idpLoginPath, {
            waitUntil: "domcontentloaded",
            timeout: 12000,
        });
        context.onSsoStage?.("IDP");
        const controls = await loginControls(page, config, target.href);
        try {
            const current = new URL(page.url());
            if (current.origin !== idp.origin || current.pathname !== config.idpLoginPath)
                throw new Error("SSO_FLOW_INVALID");
            if (!context.credentials) throw new Error("CREDENTIAL_PROVIDER_REQUIRED");
            boundary.prepareSubmission();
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
            if (
                !secret ||
                typeof secret !== "object" ||
                Array.isArray(secret) ||
                typeof secret.username !== "string" ||
                !secret.username ||
                typeof secret.password !== "string" ||
                !secret.password
            )
                throw new Error("CREDENTIAL_SHAPE_INVALID");
            boundary.protectLoginMaterial(secret.username, secret.password);
            await controls.username.fill(secret.username, { timeout: 8000 });
            await controls.password.fill(secret.password, { timeout: 8000 });
            const [submitted] = await Promise.all([
                page.waitForResponse(
                    (response) => response.url() === target.href && response.request().method() === "POST",
                    { timeout: 12000 },
                ),
                controls.submit.click({ timeout: 8000, noWaitAfter: true }),
            ]);
            if (submitted.status() >= 400) throw new Error("SSO_AUTHENTICATION_FAILED");
            if (submitted.status() < 300) throw new Error("SSO_CHALLENGE_REQUIRED");
            context.onSsoStage?.("CALLBACK");
            const [observed] = await Promise.all([
                boundary.observedDocument("landing"),
                page.waitForURL((url) => url.origin === app, { waitUntil: "domcontentloaded", timeout: 15000 }),
            ]);
            if (!observed) throw new Error("SSO_FLOW_INVALID");
        } finally {
            await Promise.allSettled(controls.handles.map((handle) => handle.dispose()));
        }
        const handoff = new URL(page.url());
        if (handoff.origin !== app) throw new Error("SSO_FLOW_INVALID");
        context.onSsoStage?.("IDENTITY");
        // The browser navigation sends Cookies and maintains unified certificate trust; read the already-received
        // response body directly to avoid executing an identity-reading script in the page under test.
        boundary.prepareIdentity(identityUrl.href);
        const [verifiedDocument, response] = await Promise.all([
            boundary.observedDocument("identity"),
            page.goto(identityUrl.href, { waitUntil: "domcontentloaded", timeout: identityTimeoutMs }),
        ]);
        if (!verifiedDocument || !response?.ok()) throw new Error("SSO_AUTHENTICATION_FAILED");
        const actual = resolvePointer((await response.json()) as JsonValue, config.identityPointer);
        if (!actual.present || typeof actual.value !== "string" || !identity.allowedIdentityIds?.includes(actual.value))
            throw new Error("IDENTITY_NOT_ALLOWED");
        // The one-time parameter carried by the callback cannot be replayed; if the callback itself is a page,
        // restore to the authorized business entry that does not need to resend that parameter.
        await boundary.authorizeBusiness();
        const restore = handoff.pathname === config.callbackPath ? entry.href : handoff.href;
        const landing = await page.goto(restore, { waitUntil: "domcontentloaded", timeout: 10000 });
        if (!landing?.ok() || new URL(page.url()).origin !== app) throw new Error("SSO_AUTHENTICATION_FAILED");
        context.protect?.((await browser.cookies()).map((cookie) => cookie.value));
        return actual.value;
    }

    try {
        const identityId = await Promise.race([login(), boundary.violation, cancelled]);
        return { identityId, dispose: async () => {} };
    } catch (error) {
        boundary.stop();
        if (signal.aborted) throw new Error("CANCELLED");
        const code =
            error instanceof Error && authErrors.has(error.message) ? error.message : "SSO_AUTHENTICATION_FAILED";
        throw new Error(code);
    } finally {
        signal.removeEventListener("abort", stop);
    }
}
