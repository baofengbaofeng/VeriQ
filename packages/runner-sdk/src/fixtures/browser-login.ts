import {
    isAllowedOrigin,
    validateSchema,
    type BrowserLoginInputLocator,
    type BrowserLoginSubmitLocator,
} from "@veriq/contracts";
/**
 * The business site initiates the fixed browser login entry, and after the callback, reads the
 * already-pinned identity endpoint in the same Context.
 * Authentication evidence records only the stage, result, and time; browser exceptions and login material do not
 * cross this module's public interface.
 */
import type { ElementHandle, Page } from "@playwright/test";
import { resolvePointer, type BrowserLoginConfigV1, type FixtureIdentityV1, type JsonValue } from "@veriq/contracts";
import { authorizedURL } from "../request-origin.js";
import type { LifecycleContext } from "../register-case.js";
import { guardBrowserLogin } from "./login-boundary.js";
import { identityTimeoutMs } from "./login-navigation.js";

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

function locate(page: Page, spec: BrowserLoginInputLocator | BrowserLoginSubmitLocator) {
    const exact = { exact: true };
    switch (spec.by) {
        case "id": {
            // Escape every code point so IDs can never introduce selector syntax.
            const id = Array.from(spec.value, (ch) => "\\" + ch.codePointAt(0)?.toString(16) + " ").join("");
            return page.locator(`css=[id="${id}"]`);
        }
        case "placeholder":
            return page.getByPlaceholder(spec.value, exact);
        case "label":
            return page.getByLabel(spec.value, exact);
        case "text":
            return page.getByText(spec.value, exact);
        case "button":
            return page.getByRole("button", { name: spec.value, ...exact });
    }
}

/**
 * Saves validated element handles without relocating, preventing test credentials from being filled into another
 * same-named login form after the page changes address.
 */
async function loginControls(page: Page, config: BrowserLoginConfigV1, target: string) {
    const locators = [
        locate(page, config.usernameLocator ?? { by: "label", value: config.usernameLabel ?? "" }),
        locate(page, config.passwordLocator ?? { by: "label", value: config.passwordLabel ?? "" }),
        locate(page, config.submitLocator ?? { by: "button", value: config.submitName ?? "" }),
    ] as const;
    const handles: ElementHandle<HTMLElement | SVGElement>[] = [];
    try {
        for (const locator of locators) handles.push(await locator.elementHandle({ timeout: 10000 }));
        const [username, password, submit] = handles;
        if (!username || !password || !submit) throw new Error("SSO_CHALLENGE_REQUIRED");
        if (!(await Promise.all(handles.map((handle) => handle.isVisible()))).every(Boolean))
            throw new Error("SSO_FLOW_INVALID");
        const matches = await submit.evaluate(
            (node, fields) => {
                if (
                    !(fields.username instanceof HTMLInputElement && fields.password instanceof HTMLInputElement) ||
                    fields.username === fields.password ||
                    !["text", "email", "tel"].includes(fields.username.type) ||
                    fields.password.type !== "password" ||
                    fields.username.readOnly ||
                    fields.password.readOnly ||
                    fields.username.disabled ||
                    fields.password.disabled ||
                    node === fields.username ||
                    node === fields.password
                )
                    return false;
                if (fields.script)
                    return (
                        node instanceof HTMLElement &&
                        !fields.username.form &&
                        !fields.password.form &&
                        !node.closest("form") &&
                        !("form" in node && node.form)
                    );
                if (!(node instanceof HTMLButtonElement || node instanceof HTMLInputElement)) return false;
                const form = node.form;
                if (!form || node.type !== "submit") return false;
                const override = (name: string, fallback: string) => node.getAttribute(name) ?? fallback;
                return (
                    fields.username.form === form &&
                    fields.password.form === form &&
                    ["", "_self"].includes(override("formtarget", form.target)) &&
                    override("formmethod", form.method).toLowerCase() === "post" &&
                    new URL(override("formaction", form.action), document.baseURI).href === fields.target
                );
            },
            { username, password, target, script: config.submitMode === "SCRIPT" },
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
 * Login credentials are read only after confirming the current identity provider and pinned controls; unverified
 * redirects or callbacks are not allowed to enter the business test.
 */
export async function authenticateBrowserLogin(
    context: LifecycleContext,
    identity: FixtureIdentityV1,
    config: BrowserLoginConfigV1,
): Promise<{ identityId: string; dispose: () => Promise<void> }> {
    if (validateSchema("BrowserLoginConfigV1", config).length) throw new Error("SSO_FLOW_INVALID");
    const { execution, page, signal } = context;
    const environment = execution.environment;
    const browser = page.context();
    const allowed = environment.allowedOrigins;
    const idp = new URL(config.idpOrigin);
    const app = new URL(environment.baseURL).origin;
    const api = new URL(environment.apiBaseURL).origin;
    const callbackOrigin = config.callbackOrigin ?? app;
    const scripted = config.submitMode === "SCRIPT";
    if (
        idp.protocol !== "https:" ||
        config.idpOrigin !== idp.origin ||
        idp.origin === app ||
        idp.origin === api ||
        callbackOrigin === idp.origin ||
        ![idp.origin, app, api, callbackOrigin].every((origin) => isAllowedOrigin(allowed, origin)) ||
        !identity.allowedIdentityIds?.length
    )
        throw new Error("SSO_ORIGIN_NOT_ALLOWED");
    const entry = authorizedURL(config.entryPath, app, allowed);
    const target = authorizedURL(config.idpSubmitPath, idp.origin, allowed);
    const loginPath = authorizedURL(config.idpLoginPath, idp.origin, allowed).pathname;
    const callbackPath = authorizedURL(config.callbackPath, callbackOrigin, allowed).pathname;
    const landingPath = config.landingPath && authorizedURL(config.landingPath, app, allowed).pathname;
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

    let boundary: Awaited<ReturnType<typeof guardBrowserLogin>>;
    try {
        boundary = await guardBrowserLogin(
            page,
            {
                app,
                api,
                idp: idp.origin,
                submitPath: target.pathname,
                callbackOrigin,
                callbackPath,
                ...(landingPath ? { landingPath } : {}),
                ...(scripted ? { scriptLoginPath: loginPath } : {}),
            },
            context.onLoginOriginDenied ?? (() => {}),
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
    const challenges = (config.challengeLocators ?? []).map((spec) =>
        locate(page, spec).filter({ visible: true }).first(),
    );
    const atLogin = (url: URL) => url.origin === idp.origin && url.pathname === loginPath;
    const atLanding = (url: URL) => url.origin === app && (!landingPath || url.pathname === landingPath);
    async function checkLoginPage() {
        if (signal.aborted) throw new Error("CANCELLED");
        for (const challenge of challenges) if (await challenge.isVisible()) throw new Error("SSO_CHALLENGE_REQUIRED");
        if (!atLogin(new URL(page.url()))) throw new Error("SSO_FLOW_INVALID");
    }
    async function login() {
        if (signal.aborted) throw new Error("CANCELLED");
        await page.goto(entry.href, { waitUntil: "domcontentloaded", timeout: 15000 });
        await page.waitForURL(atLogin, {
            waitUntil: "domcontentloaded",
            timeout: 12000,
        });
        context.onLoginStage?.("IDP");
        await checkLoginPage();
        const controls = await loginControls(page, config, target.href);
        try {
            await checkLoginPage();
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
            await checkLoginPage();
            await controls.username.fill(secret.username, { timeout: 8000 });
            await checkLoginPage();
            await controls.password.fill(secret.password, { timeout: 8000 });
            await checkLoginPage();
            if (scripted) boundary.armScriptSubmission();
            // Observe challenges throughout submission, including a successful HTTP response with a second factor.
            const challenge = Promise.race(
                challenges.map(async (locator) => {
                    await locator.waitFor({ state: "visible", timeout: 28000 });
                    if (new URL(page.url()).origin === idp.origin) throw new Error("SSO_CHALLENGE_REQUIRED");
                    return new Promise<never>(() => {});
                }),
            );
            const [submitted] = await Promise.race([
                challenge,
                Promise.all([
                    page.waitForResponse(
                        (response) =>
                            response.url() === target.href &&
                            response.request().method() === "POST" &&
                            response.request().frame() === page.mainFrame() &&
                            (scripted
                                ? ["xhr", "fetch"].includes(response.request().resourceType())
                                : response.request().isNavigationRequest()),
                        { timeout: 12000 },
                    ),
                    controls.submit.click({ timeout: 8000, noWaitAfter: true }),
                ]),
            ]);
            if (submitted.status() >= 400) throw new Error("SSO_AUTHENTICATION_FAILED");
            if (!scripted && submitted.status() < 300) throw new Error("SSO_CHALLENGE_REQUIRED");
            context.onLoginStage?.("CALLBACK");
            const [observed] = await Promise.race([
                challenge,
                Promise.all([
                    boundary.observedDocument("landing"),
                    page.waitForURL(atLanding, { waitUntil: "domcontentloaded", timeout: 15000 }),
                ]),
            ]);
            if (!observed) throw new Error("SSO_FLOW_INVALID");
        } finally {
            await Promise.allSettled(controls.handles.map((handle) => handle.dispose()));
        }
        const handoff = new URL(page.url());
        if (!atLanding(handoff)) throw new Error("SSO_FLOW_INVALID");
        context.onLoginStage?.("IDENTITY");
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
        const restore = callbackOrigin === app && handoff.pathname === callbackPath ? entry.href : handoff.href;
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
