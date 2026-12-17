/**
 * The browser checks the target and current login stage before sending requests, redirect subrequests are authorized
 * separately, and the password form is not allowed to be replayed to the business site.
 * Playwright Context routing covers subframes, popups, and WebSockets that a single-page DevTools session
 * does not cover.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import { identityTimeoutMs, LoginNavigationTracker, type Admission, type Owner } from "./login-navigation.js";
import { applyLoginDocumentPolicy, hasExactPolicyOrigin, type LoginDocumentResponse } from "./login-response-policy.js";

/**
 * All addresses come from the caller's already-checked frozen environment and authentication configuration; sites the
 * server may authorize are not added by redirects in requests.
 */
export interface LoginNetworkScope {
    app: string;
    api: string;
    idp: string;
    submitPath: string;
    callbackPath: string;
    callbackOrigin?: string;
    landingPath?: string;
    scriptLoginPath?: string;
}

const invalidResponseStreamId =
    "cdpSession.send: Protocol error (Fetch.takeResponseBodyAsStream): Invalid InterceptionId.";

interface ActiveResponse {
    rejected: boolean;
    appGet: boolean;
    canceledAt?: number;
}

interface PausedRequest extends LoginDocumentResponse {
    request: { url: string; method: string };
    redirectedRequestId?: string;
    networkId?: string;
    frameId: string;
    resourceType: string;
}

/**
 * The public installation interface allows only the selected page's network path to remain active; handlers are kept
 * until the Context closes, and callers cannot remove protection early.
 */
export async function guardBrowserLogin(
    page: Page,
    scope: LoginNetworkScope,
    onViolation: () => void,
    protect: (value: string) => void,
) {
    const context = page.context();
    // This native response policy is only accepted on the locked Chromium 158 series; unverified versions must not
    // silently continue execution.
    if (!/^158\.\d+\.\d+\.\d+$/u.test(context.browser()?.version() ?? "")) throw new Error("SSO_SCOPE_UNAVAILABLE");
    const callbackOrigin = scope.callbackOrigin ?? scope.app;
    if (![scope.app, scope.api, scope.idp, callbackOrigin].every(hasExactPolicyOrigin))
        throw new Error("SSO_SCOPE_UNAVAILABLE");
    const session = await context.newCDPSession(page);
    const tree = (await session.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    const mainFrameId = tree.frameTree.frame.id;
    const appOrigins = new Set([scope.app, scope.api]);
    const authOrigins = new Set([scope.idp, ...appOrigins]);
    let loginParent: string | undefined;
    let submitting = false;
    let callback = false;
    let loginLoader: string | undefined;
    let scriptArmed = false;
    let scriptResponse: string | undefined;
    let scriptAccepted = false;
    function loginDocument(url: URL) {
        return url.origin === scope.idp && url.pathname === scope.scriptLoginPath;
    }
    let business = false;
    let failed = false;
    let denying = false;
    let documentRedirects = 0;
    let identityTarget: string | undefined;
    let identityDeadline = 0;
    let identitySent = false;
    const loginValues = new Set<string>();
    const embeddedLoginValues = new Set<string>();
    let rejectViolation: (error: Error) => void = () => {};
    const violation = new Promise<never>((_, reject) => {
        rejectViolation = reject;
    });
    // After login completes, out-of-scope requests may still arrive; the whole case observes via onViolation, and the
    // rejected Promise is not propagated as an unhandled exception.
    void violation.catch(() => {});

    if (!mainFrameId || mainFrameId.length > 256) throw new Error("SSO_SCOPE_UNAVAILABLE");
    const lineage = new LoginNavigationTracker(decide, markViolation);
    const responseKey = randomBytes(32);
    const awaitingResponse = new Map<string, { tag: string; businessNetwork?: string }>();
    const pendingRejections = new Set<string>();
    const activeResponses = new Map<string, ActiveResponse>();

    function requestTag(networkId: string | undefined, request: PausedRequest["request"]): string | undefined {
        if (!networkId || networkId.length > 256) return;
        return createHmac("sha256", responseKey)
            .update(JSON.stringify([networkId, request.method, request.url]))
            .digest("hex");
    }

    function onTerminal({ requestId, timestamp }: { requestId: string; timestamp?: number }) {
        lineage.terminal(requestId, timestamp);
    }

    function onLoadingFailed(event: {
        requestId: string;
        timestamp: number;
        type: string;
        canceled?: boolean;
        errorText: string;
    }) {
        if (
            !failed &&
            !denying &&
            !business &&
            identityTarget &&
            event.canceled &&
            event.type === "Document" &&
            event.errorText === "net::ERR_ABORTED"
        ) {
            const canceled = lineage.canceledHandoff(event.requestId, event.timestamp);
            if (canceled) {
                if (canceled.kind === "pending") {
                    if (canceled.id) rejectCanceled(event.requestId, canceled.id, canceled.tag);
                } else if (awaitingResponse.delete(canceled.id)) lineage.response(canceled.id, false);
                else {
                    const ticket = activeResponses.get(canceled.id);
                    if (ticket?.appGet) ticket.canceledAt ??= event.timestamp;
                }
                return;
            }
        }
        onTerminal(event);
        if (failed || denying || !event.canceled || event.type !== "Document" || event.errorText !== "net::ERR_ABORTED")
            return;
        if (business) {
            const matches = [...awaitingResponse].filter(([, ticket]) => ticket.businessNetwork === event.requestId);
            if (matches.length > 1) return markViolation();
            const match = matches[0];
            if (match && awaitingResponse.get(match[0]) === match[1]) awaitingResponse.delete(match[0]);
            return;
        }
    }

    function releaseLineage(preserveInFlight = false) {
        session.off("Network.loadingFinished", onTerminal);
        if (!preserveInFlight) {
            session.off("Network.requestWillBeSent", onNetwork);
            session.off("Page.frameNavigated", onFrame);
            session.off("Network.loadingFailed", onLoadingFailed);
        }
        loginParent = undefined;
        return lineage.close(preserveInFlight);
    }

    function stop() {
        failed = true;
        awaitingResponse.clear();
        releaseLineage();
        loginValues.clear();
        embeddedLoginValues.clear();
    }

    function markViolation() {
        if (failed) return;
        failed = true;
        awaitingResponse.clear();
        releaseLineage();
        rejectViolation(new Error("SSO_ORIGIN_NOT_ALLOWED"));
        onViolation();
    }

    /**
     * The browser has proven the old hop cancelled, and a late pause is still rejected once; authentication is allowed
     * to continue only when that rejection returns an explicit expired interception identifier.
     */
    function rejectCanceled(key: string, id: string, tag: string) {
        const alreadyRejected = lineage.isCanceledFetch(id, true);
        if (!lineage.rejectCanceledHandoff(key, id, tag)) {
            if (failed && !alreadyRejected) decide(id, false, true);
            return;
        }
        void session.send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }).catch((error) => {
            if (
                !(
                    error instanceof Error &&
                    /^(?:cdpSession\.send: )?Protocol error \(Fetch\.failRequest\): Invalid InterceptionId\.?$/.test(
                        error.message,
                    )
                )
            )
                markViolation();
        });
    }

    /**
     * URLs check only explicitly saved login fields and common encodings; short values require a whole-segment match to
     * avoid falsely blocking incidental characters in normal callback parameters.
     */
    function carriesLoginMaterial(url: URL): boolean {
        if (!loginValues.size) return false;
        const components = url.pathname.split("/").map(decodeURIComponent);
        for (const [name, value] of url.searchParams) components.push(name, value);
        return components.some(
            (part) => loginValues.has(part) || [...embeddedLoginValues].some((value) => part.includes(value)),
        );
    }

    /**
     * The real password submission has only one chance to enter the navigation chain; the parent request identifier in
     * network pause events distinguishes a return hop from a separately initiated site request.
     */
    function authorized(event: PausedRequest): Admission | boolean {
        const url = new URL(event.request.url);
        if (failed || denying || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
            return false;
        if (carriesLoginMaterial(url)) return false;
        if (event.resourceType === "Document" && event.frameId !== mainFrameId) return false;
        if (business) return appOrigins.has(url.origin);
        if (!authOrigins.has(url.origin) && !(submitting && url.origin === callbackOrigin)) return false;
        const document = event.resourceType === "Document";
        if (document && event.redirectedRequestId && ++documentRedirects > 16) return false;
        const method = event.request.method;
        if (identityTarget) {
            if (!appOrigins.has(url.origin) || (method !== "GET" && method !== "HEAD")) return false;
            if (!document) return "resource";
            if (
                identitySent ||
                event.redirectedRequestId !== undefined ||
                method !== "GET" ||
                url.href !== identityTarget
            )
                return false;
            identitySent = true;
            return "identity";
        }
        const redirectedLogin = event.redirectedRequestId && event.redirectedRequestId === loginParent;
        if (method === "POST") {
            if (
                !submitting ||
                !loginValues.size ||
                (scope.scriptLoginPath
                    ? !scriptArmed || !loginLoader || !["XHR", "Fetch"].includes(event.resourceType)
                    : !document) ||
                url.origin !== scope.idp ||
                url.pathname !== scope.submitPath ||
                url.href !== scope.idp + scope.submitPath ||
                event.redirectedRequestId ||
                loginParent
            )
                return false;
            loginParent = event.requestId;
            if (scope.scriptLoginPath) {
                scriptArmed = false;
                return "submission";
            }
            return "chain";
        }
        if (method !== "GET" && method !== "HEAD") return false;
        if (document && url.origin === scope.idp) url.searchParams.forEach(protect);
        if (!submitting) return isIdpRead(url.origin, event.resourceType, method) ? "initialIdpRead" : "initial";
        if (lineage.confirmed("landing") && document) return appOrigins.has(url.origin) && "handoff";
        if (!document && appOrigins.has(url.origin)) return "resource";
        if (url.origin === scope.idp && !callback) {
            // Identity-site read requests during the fill phase must be an approved submission's main-document
            // navigation; concurrently initiated script requests do not have this chain.
            if (scope.scriptLoginPath || !document || !redirectedLogin) return false;
            loginParent = event.requestId;
            return "chain";
        }
        if (!document || method !== "GET") return false;
        if (!callback) {
            // A script navigates independently of its completed POST. Consume its verified response just once.
            const validParent = scope.scriptLoginPath
                ? scriptAccepted && !event.redirectedRequestId && !!loginLoader
                : redirectedLogin;
            if (!validParent || url.origin !== callbackOrigin || url.pathname !== scope.callbackPath) return false;
            callback = true;
            scriptAccepted = false;
            loginParent = event.requestId;
            url.searchParams.forEach(protect);
            if (url.origin !== scope.app || (scope.landingPath && url.pathname !== scope.landingPath))
                return "callback";
        } else {
            if (!redirectedLogin && !(lineage.confirmed("callback") && !event.redirectedRequestId)) return false;
            if (url.origin !== scope.app || (scope.landingPath && url.pathname !== scope.landingPath)) return false;
            loginParent = event.requestId;
            url.searchParams.forEach(protect);
        }
        return "landing";
    }

    function owner(origin: string): Owner {
        if (origin === scope.app) return "APP";
        if (origin === scope.api) return "API";
        if (origin === scope.idp) return "IDP";
        return "OTHER";
    }

    function decide(
        id: string,
        allowed: boolean,
        document: boolean,
        admission?: Admission,
        tag?: string,
        acknowledged?: () => void,
        businessNetwork?: string,
    ) {
        if (allowed && admission === "submission") {
            if (!tag || id !== loginParent || scriptResponse) allowed = false;
            else scriptResponse = tag;
        }
        if (allowed && document) {
            const count = awaitingResponse.size + activeResponses.size;
            if (
                !tag ||
                count >= 8 ||
                awaitingResponse.has(id) ||
                activeResponses.has(id) ||
                (business && !lineage.withinBudget(count + 1))
            )
                allowed = false;
            else awaitingResponse.set(id, { tag, ...(businessNetwork ? { businessNetwork } : {}) });
        }
        if (allowed && !failed && !denying && !(submitting && admission === "initial")) {
            void session
                .send("Fetch.continueRequest", {
                    requestId: id,
                    interceptResponse: document || admission === "submission",
                })
                .then(acknowledged, () => {
                    acknowledged?.();
                    markViolation();
                });
        } else {
            if (pendingRejections.has(id)) return;
            const first = !denying;
            denying = true;
            const active = activeResponses.get(id);
            if (active?.rejected) return;
            if (active) active.rejected = true;
            if (!id || id.length > 256 || pendingRejections.size >= 118) return markViolation();
            pendingRejections.add(id);
            if (first) {
                awaitingResponse.clear();
                releaseLineage();
            }
            const settled = () => {
                pendingRejections.delete(id);
                markViolation();
            };
            void session
                .send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" })
                .then(settled, settled);
        }
    }

    /**
     * The main frame reading the fixed identity site before filling does not depend on business document ownership;
     * after filling, the same target is rejected directly, and late network notifications cannot become admission
     * proof for other hops.
     */
    function isIdpRead(origin: string, type: string, method: string) {
        return owner(origin) === "IDP" && !!type && type !== "Document" && (method === "GET" || method === "HEAD");
    }

    function onNetwork(event: {
        requestId: string;
        loaderId: string;
        timestamp?: number;
        frameId?: string;
        type?: string;
        documentURL: string;
        request: { url: string; method: string };
        redirectResponse?: unknown;
    }) {
        if (failed || denying) return;
        if (business) {
            if (lineage.isCanceledHandoff(event.requestId)) markViolation();
            return;
        }
        try {
            const url = new URL(event.request.url);
            if (!["http:", "https:"].includes(url.protocol)) return;
            if (event.frameId !== mainFrameId || !event.type || !["GET", "HEAD", "POST"].includes(event.request.method))
                return markViolation();
            if (isIdpRead(url.origin, event.type, event.request.method)) {
                if (!event.requestId || event.requestId.length > 256 || !event.loaderId || event.loaderId.length > 256)
                    markViolation();
                return;
            }
            const submitted = scope.scriptLoginPath && event.request.method === "POST";
            if (submitted && (!loginDocument(new URL(event.documentURL)) || event.loaderId !== loginLoader))
                return markViolation();
            const tag =
                (event.type === "Document" || submitted) && !url.username && !url.password && !carriesLoginMaterial(url)
                    ? requestTag(event.requestId, event.request)
                    : undefined;
            const target = owner(url.origin);
            const source = owner(new URL(event.documentURL).origin);
            lineage.network(event.requestId, {
                ...(tag ? { tag } : {}),
                loader: event.loaderId,
                ...(event.timestamp === undefined ? {} : { time: event.timestamp }),
                type: event.type,
                method: event.request.method,
                target,
                owner: source,
                redirected: event.redirectResponse !== undefined,
            });
        } catch {
            markViolation();
        }
    }

    function onFrame({ frame }: { frame: { id: string; url: string; loaderId: string } }) {
        if (frame.id === mainFrameId && URL.canParse(frame.url)) {
            const current = new URL(frame.url);
            loginLoader = loginDocument(current) ? frame.loaderId : undefined;
            lineage.frame(frame.loaderId, owner(current.origin));
        }
    }

    /**
     * Completes sensitive address checks before the current pause event returns. When pairing later or waiting for
     * document fulfillment, only protocol identifiers and classification are held; response bodies are always handled
     * by the existing policy.
     */
    session.on("Fetch.requestPaused", (event: PausedRequest) => {
        const id = event.requestId;
        try {
            const document = event.resourceType === "Document";
            const target = new URL(event.request.url);
            const atResponse = event.responseStatusCode !== undefined || event.responseErrorReason !== undefined;
            const networkId = event.networkId;
            if (atResponse && scriptResponse && id === loginParent) {
                const tag = scriptResponse;
                scriptResponse = undefined;
                const status = event.responseStatusCode ?? 0;
                if (
                    failed ||
                    denying ||
                    event.frameId !== mainFrameId ||
                    !loginLoader ||
                    !["XHR", "Fetch"].includes(event.resourceType) ||
                    event.responseErrorReason ||
                    tag !== requestTag(networkId, event.request) ||
                    status < 200 ||
                    (status >= 300 && status < 400)
                )
                    return decide(id, false, false);
                scriptAccepted = status < 300;
                void session.send("Fetch.continueResponse", { requestId: id }).catch(markViolation);
                return;
            }
            if (atResponse) {
                const expected = awaitingResponse.get(id);
                awaitingResponse.delete(id);
                if (
                    failed ||
                    denying ||
                    !document ||
                    event.frameId !== mainFrameId ||
                    !expected ||
                    expected.tag !== requestTag(event.networkId, event.request)
                )
                    return decide(id, false, document);
                const status = event.responseStatusCode ?? 0;
                const successfulDocument =
                    !event.responseErrorReason && status >= 200 && status < 300 && status !== 204 && status !== 205;
                const ticket: ActiveResponse = {
                    rejected: false,
                    appGet: successfulDocument && target.origin === scope.app && event.request.method === "GET",
                };
                const responseNetwork = business ? undefined : networkId;
                activeResponses.set(id, ticket);
                if (!successfulDocument) lineage.response(id, false);
                void applyLoginDocumentPolicy(
                    session,
                    event,
                    appOrigins,
                    target.origin === scope.idp || !appOrigins.has(target.origin),
                    () => failed || denying || ticket.canceledAt !== undefined,
                    loginDocument(target) ? scope.idp + scope.submitPath : undefined,
                    loginDocument(target)
                        ? callbackOrigin
                        : target.origin === callbackOrigin && callback
                          ? scope.app
                          : undefined,
                )
                    .then(() => {
                        if (activeResponses.get(id) !== ticket) return;
                        if (ticket.canceledAt !== undefined) throw new Error("SSO_ORIGIN_NOT_ALLOWED");
                        activeResponses.delete(id);
                        if (successfulDocument && !failed && !denying) lineage.response(id, true);
                    })
                    .catch((error: unknown) => {
                        // Revoke the ticket and candidate permission for the corresponding subresource only when the
                        // browser confirms the same main document was cancelled and the stream-open report shows
                        // interception failed.
                        if (
                            !failed &&
                            !denying &&
                            activeResponses.get(id) === ticket &&
                            ticket.canceledAt !== undefined &&
                            responseNetwork &&
                            lineage.canceledHandoff(responseNetwork, ticket.canceledAt)?.id === id &&
                            error instanceof Error &&
                            error.message === invalidResponseStreamId
                        ) {
                            activeResponses.delete(id);
                            lineage.response(id, false);
                            return;
                        }
                        markViolation();
                        decide(id, false, document);
                    })
                    .finally(() => {
                        if (activeResponses.get(id) === ticket) activeResponses.delete(id);
                    });
                return;
            }
            if (event.networkId && lineage.isIdentityHandoff(event.networkId)) {
                const tag = document ? requestTag(event.networkId, event.request) : undefined;
                if (event.frameId !== mainFrameId || !document || event.redirectedRequestId !== undefined || !tag) {
                    markViolation();
                    return decide(id, false, document);
                }
                if (awaitingResponse.has(id) || activeResponses.has(id)) {
                    markViolation();
                    return decide(id, false, document);
                }
                if (lineage.isCanceledHandoff(event.networkId)) rejectCanceled(event.networkId, id, tag);
                else {
                    lineage.holdIdentityHandoff(event.networkId, id, tag);
                    if (failed) decide(id, false, document);
                }
                return;
            }
            if (lineage.isCanceledFetch(id)) return decide(id, false, document);
            if (lineage.isContinuing(id)) return markViolation();
            if (!id || id.length > 256) return decide(id, false, document);
            const admission = authorized(event);
            const tag = document || admission === "submission" ? requestTag(event.networkId, event.request) : undefined;
            if (typeof admission === "boolean")
                return decide(
                    id,
                    admission,
                    document,
                    undefined,
                    tag,
                    undefined,
                    business ? event.networkId : undefined,
                );
            if (event.frameId !== mainFrameId || !event.networkId) return decide(id, false, document);
            lineage.paused(event.networkId, {
                id,
                admission,
                ...(tag ? { responseTag: tag } : {}),
                ...(event.redirectedRequestId === undefined ? {} : { parent: event.redirectedRequestId }),
                type: event.resourceType,
                method: event.request.method,
                target: owner(target.origin),
                redirected: event.redirectedRequestId !== undefined,
            });
        } catch {
            decide(id, false, event.resourceType === "Document");
        }
    });

    // Context routing is used to exclude HTTP requests from other pages or those that cannot be attributed; CDP
    // verifies hop by hop on the main page without relying on the first route callback.
    await context.route("**/*", async (route) => {
        let main = false;
        try {
            main = route.request().frame() === page.mainFrame();
        } catch {
            // First popup requests with no page ownership yet and requests without a frame must be rejected; the same
            // context cannot be inferred from the source string.
        }
        if (!failed && main) return route.continue();
        await route.abort("blockedbyclient");
        markViolation();
    });
    await context.routeWebSocket("**/*", async (route) => {
        // Forbid establishing remote WebSockets and close only the page-side connection, so messages do not leave the
        // browser without passing through the ordinary HTTP route.
        await route.close({ code: 1008, reason: "Blocked by browser login network policy" });
        markViolation();
    });
    // Even if a popup or embedded frame has not yet sent an HTTP request, stop the attempt and forbid further egress
    // when a new target is observed.
    context.on("page", markViolation);
    context.once("close", stop);
    page.on("frameattached", markViolation);
    // Native connection policy may block an off-site navigation before Fetch sees the request.
    session.on("Page.frameRequestedNavigation", ({ frameId, url }) => {
        if (failed || business || frameId !== mainFrameId || !scriptAccepted || callback) return;
        try {
            const requested = new URL(url);
            if (
                requested.origin !== callbackOrigin ||
                requested.pathname !== scope.callbackPath ||
                carriesLoginMaterial(requested)
            )
                markViolation();
        } catch {
            markViolation();
        }
    });
    session.on("Page.frameNavigated", onFrame);
    session.on("Network.requestWillBeSent", onNetwork);
    session.on("Network.loadingFinished", onTerminal);
    session.on("Network.loadingFailed", onLoadingFailed);

    function canAuthorizeBusiness(): boolean {
        return !failed && !denying && !awaitingResponse.size && !activeResponses.size && lineage.confirmed("identity");
    }

    function completeBusinessAuthorization() {
        if (!canAuthorizeBusiness() || !releaseLineage(true)) {
            markViolation();
            throw new Error("SSO_ORIGIN_NOT_ALLOWED");
        }
        business = true;
        loginValues.clear();
        embeddedLoginValues.clear();
    }

    await session.send("Network.enable");
    await session.send("Page.enable");
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    return {
        violation,
        /**
         * Tightens reachable targets before filling begins, pauses business-direction requests before the real return
         * hop, and keeps login fields only at the established identity site.
         */
        armScriptSubmission() {
            if (!scope.scriptLoginPath || !submitting || !loginLoader || loginParent || scriptArmed || failed)
                throw new Error("SSO_FLOW_INVALID");
            scriptArmed = true;
        },
        prepareSubmission() {
            submitting = true;
        },
        /**
         * Derives a bounded match set from the given fields, used only during the authentication phase; no original
         * value or match result enters reports or error text.
         */
        protectLoginMaterial(username: string, password: string) {
            for (const value of [username, password]) {
                const bytes = Buffer.from(value);
                for (const variant of [
                    value,
                    encodeURIComponent(value),
                    bytes.toString("base64"),
                    bytes.toString("base64url"),
                ]) {
                    loginValues.add(variant);
                    if (value.length >= 8) embeddedLoginValues.add(variant);
                }
            }
        },
        /**
         * Observes the verified return chain entering the configured business callback; a page reload or
         * matching route alone cannot prove the identity was established.
         */
        observedDocument(kind: "landing" | "identity") {
            return lineage.committed(kind);
        },
        /**
         * A single identity navigation in the same browser reuses Chromium's certificate trust and Cookies; any
         * redirect of the fixed address is rejected before sending.
         */
        prepareIdentity(target: string) {
            if (identityTarget !== undefined) {
                if (identityTarget !== target) {
                    markViolation();
                    throw new Error("SSO_ORIGIN_NOT_ALLOWED");
                }
                return;
            }
            lineage.prepareIdentityHandoffs();
            identityTarget = target;
            identityDeadline = performance.now() + identityTimeoutMs;
        },
        /**
         * After identity success, disables outbound permission for the identity site; business requests continue to be
         * checked by the same boundary but are no longer limited by the login method.
         */
        authorizeBusiness() {
            const waiting = canAuthorizeBusiness() && lineage.waitForResources(identityDeadline - performance.now());
            if (!waiting) return completeBusinessAuthorization();
            return waiting.then(() => {
                if (performance.now() >= identityDeadline) markViolation();
                completeBusinessAuthorization();
            });
        },
        /**
         * Closes network authorization immediately after authentication failure or cancellation, until the caller shuts
         * down the browser following the existing lease and Context finalization flow.
         */
        stop,
    };
}
