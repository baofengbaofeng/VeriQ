/**
 * Uses the two event orders and cross-hop identifier relationships already observed by a real browser to verify
 * document ownership, response fulfillment, and current authentication-window evidence before the continue command
 * is sent.
 */
import { EventEmitter } from "node:events";
import type { Page } from "@playwright/test";
import { guardBrowserLogin } from "../src/fixtures/login-boundary.js";
import { afterEach, expect, test, vi } from "vitest";
import { LoginNavigationTracker, type Admission, type Owner } from "../src/fixtures/login-navigation.js";

function fixture(holdAcknowledgements = false) {
    const decide = vi.fn((...args: unknown[]) => {
        const ack = args[5];
        if (!holdAcknowledgements && typeof ack === "function") ack();
    });
    const violation = vi.fn(() => {
        lineage.close();
    });
    const lineage = new LoginNavigationTracker(decide, violation);
    function join(
        id: string,
        loader: string,
        admission: Admission,
        owner: Owner = "APP",
        networkFirst = true,
        key = id,
        parent?: string,
    ) {
        const hop = {
            type: admission === "resource" ? "Script" : "Document",
            method: "GET",
            target: "APP" as const,
            redirected: parent !== undefined,
        };
        const network = () => lineage.network(key, { ...hop, loader, owner });
        const paused = () => lineage.paused(key, { ...hop, id, admission, ...(parent ? { parent } : {}) });
        if (networkFirst) {
            network();
            paused();
        } else {
            paused();
            network();
        }
    }
    return { lineage, decide, violation, join };
}

afterEach(() => vi.useRealTimers());

test.each([true, false])("requires the approved owner and loader before and after Frame, network first %s", (first) => {
    const { lineage, decide, join } = fixture();
    join("landing", "app-loader", "landing");
    lineage.response("landing", true);
    join("old-before", "idp-loader", "resource", "IDP", first);
    lineage.frame("app-loader", "APP");
    join("old-after", "idp-loader", "resource", "IDP", first);
    join("wrong-owner", "app-loader", "resource", "IDP", first);
    join("wrong-loader", "idp-loader", "resource", "APP", first);
    join("approved", "app-loader", "resource", "APP", first);
    expect(decide.mock.calls.map(([id, allowed]) => [id, allowed])).toEqual([
        ["landing", true],
        ["old-before", false],
        ["old-after", false],
        ["wrong-owner", false],
        ["wrong-loader", false],
        ["approved", true],
    ]);
    expect(lineage.close()).toBe(true);
});

test.each([true, false])("holds a resource and commit confirmation until document fulfillment is %s", async (ok) => {
    const { lineage, decide, join } = fixture();
    join("landing", "app-loader", "landing");
    lineage.frame("app-loader", "APP");
    const committed = lineage.committed();
    join("script", "app-loader", "resource");
    expect(decide.mock.calls.map(([id]) => id)).toEqual(["landing"]);
    lineage.response("landing", ok);
    expect(decide.mock.calls.at(-1)?.slice(0, 2)).toEqual(["script", ok]);
    lineage.close();
    await expect(committed).resolves.toBe(ok);
});

test("links redirect hops sharing one network identifier and rejects a repeated Fetch identifier", () => {
    const { lineage, decide, join } = fixture();
    join("post", "loader", "chain", "IDP", true, "navigation");
    join("callback", "loader", "landing", "APP", false, "navigation", "post");
    lineage.response("callback", false);
    join("final", "loader", "landing", "APP", true, "navigation", "callback");
    join("final", "loader", "landing", "APP", true, "navigation", "callback");
    join("orphan", "loader", "chain", "IDP", true, "another", "post");
    expect(decide.mock.calls.map(([, allowed]) => allowed)).toEqual([true, true, true, false, false]);
    lineage.close();
});

test("closes a pending authentication request before business admission or timeout", () => {
    vi.useFakeTimers();
    const hop = {
        id: "p",
        method: "GET",
        type: "Script",
        target: "APP",
        redirected: false,
        admission: "resource",
    } as const;
    for (const ending of ["business", "timeout"]) {
        const { lineage, decide, violation } = fixture();
        lineage.paused("network", hop);
        if (ending === "business") expect(lineage.close()).toBe(false);
        else {
            vi.runAllTimers();
            expect(violation).toHaveBeenCalledOnce();
        }
        lineage.network("network", { ...hop, loader: "later", owner: "APP" });
        expect(decide.mock.calls.map(([id, allowed]) => [id, allowed])).toEqual([["p", false]]);
    }
});

test("bounds retained protocol identifiers and fails closed for absent or oversized attribution", () => {
    const network = {
        method: "GET",
        type: "Document",
        target: "APP",
        redirected: false,
        loader: "l",
        owner: "APP",
    } as const;
    for (const bad of ["", "x".repeat(257)]) {
        for (const field of ["network", "loader"]) {
            const { lineage, violation } = fixture();
            lineage.network(field === "network" ? bad : "n", { ...network, loader: field === "loader" ? bad : "l" });
            expect(violation).toHaveBeenCalledOnce();
        }
    }
    const { lineage, violation, decide } = fixture();
    for (let i = 0; i < 128; i++) lineage.network("key" + i, network);
    expect(violation).toHaveBeenCalledOnce();
    expect(decide).not.toHaveBeenCalled();
});

/**
 * Controls the confirmation timing of document fulfillment on the same guard session, separately verifying the
 * continue and reject counts of original browser commands; cancellation must not settle the same request twice.
 */
async function initialBoundaryFixture(holdScript = false, holdHandoff?: "open" | "fulfill") {
    const session = new EventEmitter();
    function deferred() {
        let resolve!: () => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<void>((ok, fail) => {
            resolve = ok;
            reject = fail;
        });
        return { promise, resolve, reject };
    }
    const fulfilled = deferred();
    const scriptAck = deferred();
    const handoffAck = deferred();
    const sent = deferred();
    const commands: Array<{ name: string; id?: string }> = [];
    const transport = Object.assign(session, {
        async send(name: string, args?: { requestId?: string }) {
            commands.push({ name, ...(args?.requestId ? { id: args.requestId } : {}) });
            if (holdScript && name === "Fetch.continueRequest" && args?.requestId === "script") await scriptAck.promise;
            if (name === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
            if (name === "Fetch.takeResponseBodyAsStream") {
                if (holdHandoff === "open" && args?.requestId === "handoff") await handoffAck.promise;
                return { stream: "body" };
            }
            if (name === "IO.read") return { data: "ok", eof: true };
            if (name === "Fetch.fulfillRequest") {
                sent.resolve();
                if (holdHandoff === "fulfill" && args?.requestId === "handoff") await handoffAck.promise;
                else await fulfilled.promise;
            }
            return {};
        },
    });
    const context = Object.assign(new EventEmitter(), {
        browser: () => ({ version: () => "158.0.0.0" }),
        newCDPSession: async () => transport,
        route: async () => {},
        routeWebSocket: async () => {},
    });
    const page = Object.assign(new EventEmitter(), { context: () => context });
    const app = "https://app.example",
        idp = "https://idp.example";
    const denied = vi.fn();
    const guard = await guardBrowserLogin(
        page as unknown as Page,
        { app, idp, api: "https://api.example", submitPath: "/submit", callbackPath: "/callback" },
        denied,
        () => {},
    );
    return { session, guard, fulfilled, sent, scriptAck, handoffAck, commands, app, idp, denied };
}

async function boundaryFixture(holdScript = false, holdHandoff?: "open" | "fulfill") {
    const { session, guard, fulfilled, sent, scriptAck, handoffAck, commands, app, idp, denied } =
        await initialBoundaryFixture(holdScript, holdHandoff);
    guard.prepareSubmission();
    guard.protectLoginMaterial("fixture-account", "fixture-only");
    function send(
        id: string,
        url: string,
        method: string,
        type: string,
        networkId: string | undefined,
        loaderId: string,
        doc: string,
        frameId = "main",
        parent?: string,
        timestamp = 20,
    ) {
        const request = { url, method };
        if (networkId)
            session.emit("Network.requestWillBeSent", {
                requestId: networkId,
                timestamp,
                request,
                loaderId,
                frameId,
                type,
                documentURL: doc,
                ...(parent ? { redirectResponse: {} } : {}),
            });
        session.emit("Fetch.requestPaused", {
            requestId: id,
            request,
            networkId,
            frameId,
            resourceType: type,
            redirectedRequestId: parent,
        });
    }
    send("post", idp + "/submit", "POST", "Document", "navigation", "new", idp + "/submit");
    session.emit("Fetch.requestPaused", {
        requestId: "post",
        networkId: "navigation",
        frameId: "main",
        resourceType: "Document",
        request: { method: "POST", url: idp + "/submit" },
        responseStatusCode: 303,
        responseHeaders: [],
    });
    send("doc", app + "/callback", "GET", "Document", "navigation", "new", app + "/callback", "main", "post");
    session.emit("Fetch.requestPaused", {
        requestId: "doc",
        request: { method: "GET", url: app + "/callback" },
        frameId: "main",
        resourceType: "Document",
        networkId: "navigation",
        responseStatusCode: 200,
        responseHeaders: [],
    });
    await sent.promise;
    const script = (networkId: string | undefined = "resource", frameId = "main", loader = "new", source = app) =>
        send("script", app + "/asset", "GET", "Script", networkId, loader, source + "/page", frameId);
    const decisions = () => commands.filter(({ id }) => id === "script").map(({ name }) => name);
    async function verifyIdentity() {
        guard.prepareIdentity(app + "/me");
        const confirmed = guard.observedDocument("identity");
        send("me", app + "/me", "GET", "Document", "identity-net", "identity-loader", app + "/me");
        session.emit("Fetch.requestPaused", {
            requestId: "me",
            networkId: "identity-net",
            frameId: "main",
            resourceType: "Document",
            request: { method: "GET", url: app + "/me" },
            responseStatusCode: 200,
            responseHeaders: [],
        });
        session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "identity-loader", url: app + "/me" } });
        await expect(confirmed).resolves.toBe(true);
    }
    return {
        session,
        guard,
        fulfilled,
        script,
        decisions,
        app,
        idp,
        commands,
        send,
        verifyIdentity,
        denied,
        scriptAck,
        handoffAck,
    };
}

test.each(["success", "failure", "stop", "business"] as const)("settles the paused script once on %s", async (end) => {
    const { guard, fulfilled, script, decisions } = await boundaryFixture();
    script();
    expect(decisions()).toEqual([]);
    if (end === "failure") fulfilled.reject(new Error("fixture"));
    else if (end === "stop") guard.stop();
    else if (end === "business") expect(() => guard.authorizeBusiness()).toThrow("SSO_ORIGIN_NOT_ALLOWED");
    else fulfilled.resolve();
    if (end === "failure") await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(decisions()).toEqual([end === "success" ? "Fetch.continueRequest" : "Fetch.failRequest"]);
    guard.stop();
    fulfilled.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(decisions()).toHaveLength(1);
});

test.each(["missingNetwork", "otherFrame", "oldBefore", "oldAfter"] as const)(
    "rejects a request to the allowed APP endpoint with %s provenance",
    async (kind) => {
        const { session, guard, fulfilled, script, decisions, app, idp } = await boundaryFixture();
        fulfilled.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (kind === "oldAfter")
            session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
        if (kind === "missingNetwork") script("");
        else if (kind === "otherFrame") script("resource", "child");
        else script("resource", "main", "old", idp);
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        expect(decisions()).toEqual(["Fetch.failRequest"]);
    },
);

test("preserves late APP resources while an independently owned API identity document is committing", async () => {
    const { lineage, join, decide } = fixture();
    join("landing", "app-loader", "landing");
    lineage.response("landing", true);
    const observing = lineage.committed("identity");
    const api = { method: "GET", type: "Document", target: "API", redirected: false } as const;
    lineage.paused("api-nav", { ...api, id: "me", admission: "identity" });
    lineage.network("api-nav", { ...api, loader: "api-loader", owner: "API" });
    lineage.frame("api-loader", "API");
    join("late-app", "app-loader", "resource", "APP");
    join("api-script", "api-loader", "resource", "API");
    expect(decide.mock.calls.map(([id]) => id)).toEqual(["landing", "me", "late-app"]);
    lineage.response("me", true);
    await expect(observing).resolves.toBe(true);
    expect(decide.mock.calls.at(-1)?.slice(0, 2)).toEqual(["api-script", true]);
    lineage.close();
});

test.each(["unknown", "doc"])("rejects undocumented or replayed response %s before opening the body", async (id) => {
    const { session, guard, commands, app, fulfilled } = await boundaryFixture();
    const reads = commands.filter((entry) => entry.name === "Fetch.takeResponseBodyAsStream").length;
    session.emit("Fetch.requestPaused", {
        requestId: id,
        networkId: "navigation",
        frameId: "main",
        resourceType: "Document",
        request: { method: "GET", url: app + "/callback" },
        responseStatusCode: 200,
        responseHeaders: [],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
        expect(commands.filter((entry) => entry.name === "Fetch.takeResponseBodyAsStream")).toHaveLength(reads);
        expect(commands.filter((entry) => entry.name === "Fetch.failRequest" && entry.id === id)).toHaveLength(1);
    } finally {
        guard.stop();
        fulfilled.resolve();
    }
});

test.each(["duplicate", "repeated", "invalidDuplicate", "terminal"])(
    "rejects a waiting script exactly once when %s arrives",
    async (event) => {
        const { session, guard, fulfilled, script, decisions, app } = await boundaryFixture();
        script();
        if (event !== "terminal") {
            for (let n = 0; n < (event === "repeated" ? 2 : 1); n++)
                session.emit("Fetch.requestPaused", {
                    requestId: "script",
                    networkId: event === "invalidDuplicate" ? undefined : "resource",
                    frameId: "main",
                    resourceType: "Script",
                    request: { method: "GET", url: app + "/asset" },
                });
        } else session.emit("Network.loadingFailed", { requestId: "resource" });
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        fulfilled.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(decisions()).toEqual(["Fetch.failRequest"]);
    },
);

test.each(["url", "method", "network", "frame", "type", "valid"] as const)(
    "verifies business document response admission before the body is touched for %s",
    async (kind) => {
        const { session, guard, fulfilled, commands, app, send, verifyIdentity } = await boundaryFixture();
        fulfilled.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await verifyIdentity();
        guard.authorizeBusiness();
        send("business", app + "/home", "GET", "Document", "request", "business-loader", app + "/home");
        const reads = commands.filter((entry) => entry.name === "Fetch.takeResponseBodyAsStream").length;
        session.emit("Fetch.requestPaused", {
            requestId: "business",
            networkId: kind === "network" ? "another" : "request",
            frameId: kind === "frame" ? "another" : "main",
            resourceType: kind === "type" ? "Script" : "Document",
            request: { method: kind === "method" ? "POST" : "GET", url: app + (kind === "url" ? "/else" : "/home") },
            responseStatusCode: 200,
            responseHeaders: [],
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(commands.filter((entry) => entry.name === "Fetch.takeResponseBodyAsStream")).toHaveLength(
            reads + Number(kind === "valid"),
        );
        expect(commands.filter((entry) => entry.name === "Fetch.failRequest" && entry.id === "business")).toHaveLength(
            Number(kind !== "valid"),
        );
        guard.stop();
    },
);

test.each(["success", "failure", "duplicate"] as const)(
    "preserves an approved resource across identity confirmation until its %s acknowledgement",
    async (outcome) => {
        const { session, guard, fulfilled, script, decisions, app, verifyIdentity, scriptAck } =
            await boundaryFixture(true);
        fulfilled.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        script();
        await verifyIdentity();
        expect(decisions()).toEqual(["Fetch.continueRequest"]);
        try {
            expect(() => guard.authorizeBusiness()).not.toThrow();
            if (outcome === "duplicate")
                session.emit("Fetch.requestPaused", {
                    requestId: "script",
                    networkId: "resource",
                    frameId: "main",
                    resourceType: "Script",
                    request: { method: "GET", url: app + "/asset" },
                });
            if (outcome === "failure") scriptAck.reject(new Error("fixture"));
            else scriptAck.resolve();
            if (outcome !== "success") await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(decisions()).toEqual(["Fetch.continueRequest"]);
        } finally {
            scriptAck.resolve();
            guard.stop();
        }
    },
);

test.each(["stale", "active", "confirmed"] as const)(
    "retires only a confirmed canceled handoff with %s evidence",
    async (kind) => {
        const { session, guard, fulfilled, app, send, verifyIdentity, handoffAck } = await boundaryFixture(
            false,
            "fulfill",
        );
        fulfilled.resolve();
        session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
        await new Promise<void>((resolve) => setImmediate(resolve));
        send("handoff", app + "/home", "GET", "Document", "handoff-net", "next", app + "/home");
        if (kind === "active") {
            session.emit("Fetch.requestPaused", {
                requestId: "handoff",
                networkId: "handoff-net",
                frameId: "main",
                resourceType: "Document",
                request: { method: "GET", url: app + "/home" },
                responseStatusCode: 200,
                responseHeaders: [],
            });
        }
        await verifyIdentity();
        session.emit("Network.loadingFailed", {
            requestId: "handoff-net",
            type: "Document",
            canceled: true,
            errorText: "net::ERR_ABORTED",
            timestamp: kind === "stale" ? 19 : 21,
        });
        try {
            if (kind === "confirmed") expect(() => guard.authorizeBusiness()).not.toThrow();
            else expect(() => guard.authorizeBusiness()).toThrow("SSO_ORIGIN_NOT_ALLOWED");
        } finally {
            handoffAck.resolve();
            guard.stop();
        }
    },
);

test.each(["confirmed", "missing", "stale", "unrelated", "wrong-command", "late-commit", "api", "head", "resource"])(
    "requires matching cancellation and stream-open failure for an active handoff with %s evidence",
    async (kind) => {
        const { session, guard, fulfilled, app, send, verifyIdentity, handoffAck, commands } = await boundaryFixture(
            false,
            "open",
        );
        try {
            fulfilled.resolve();
            session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
            await new Promise<void>((resolve) => setImmediate(resolve));
            const origin = kind === "api" ? "https://api.example" : app;
            const url = origin + "/home";
            const method = kind === "head" ? "HEAD" : "GET";
            send("handoff", url, method, "Document", "handoff-net", "next", url);
            session.emit("Fetch.requestPaused", {
                requestId: "handoff",
                networkId: "handoff-net",
                frameId: "main",
                resourceType: "Document",
                request: { method, url },
                responseStatusCode: 200,
                responseHeaders: [],
            });
            expect(commands).toContainEqual({ name: "Fetch.takeResponseBodyAsStream", id: "handoff" });
            await verifyIdentity();
            if (kind === "resource") send("dependent", app + "/asset", "GET", "Script", "asset-net", "next", url);
            if (kind !== "missing")
                session.emit("Network.loadingFailed", {
                    requestId: kind === "unrelated" ? "other-net" : "handoff-net",
                    type: "Document",
                    canceled: true,
                    errorText: "net::ERR_ABORTED",
                    timestamp: kind === "stale" ? 19 : 21,
                });
            if (kind === "late-commit")
                session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "next", url } });
            const command = kind === "wrong-command" ? "Fetch.fulfillRequest" : "Fetch.takeResponseBodyAsStream";
            handoffAck.reject(new Error("cdpSession.send: Protocol error (" + command + "): Invalid InterceptionId."));
            if (kind === "confirmed") {
                await new Promise<void>((resolve) => setImmediate(resolve));
                expect(() => guard.authorizeBusiness()).not.toThrow();
                expect(commands.filter(({ id }) => id === "handoff")).toEqual([
                    { name: "Fetch.continueRequest", id: "handoff" },
                    { name: "Fetch.takeResponseBodyAsStream", id: "handoff" },
                ]);
            } else {
                await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
                if (kind === "resource")
                    expect(commands.filter(({ id }) => id === "dependent")).toEqual([
                        { name: "Fetch.failRequest", id: "dependent" },
                    ]);
            }
        } finally {
            handoffAck.resolve();
            guard.stop();
        }
    },
);

test.each([
    "confirmed",
    "no-landing",
    "no-identity",
    "wrong-key",
    "api",
    "wrong-owner",
    "redirect",
    "head",
    "stale",
    "missing-start",
    "missing-end",
    "new-network",
    "committed",
    "userinfo",
    "login-material",
    "late-fetch",
] as const)("retires an unpaired APP handoff only with matching cancellation and %s evidence", async (kind) => {
    const { session, guard, fulfilled, app, verifyIdentity, commands, denied } = await boundaryFixture();
    try {
        fulfilled.resolve();
        if (kind !== "no-landing")
            session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const address = new URL("/home", kind === "api" ? "https://api.example" : app);
        if (kind === "userinfo") address.username = "fixture-account";
        if (kind === "login-material") address.searchParams.set("login", "fixture-account");
        const url = address.href;
        if (kind === "new-network") guard.prepareIdentity(app + "/me");
        session.emit("Network.requestWillBeSent", {
            requestId: "handoff-net",
            loaderId: "next",
            frameId: "main",
            type: "Document",
            documentURL: kind === "wrong-owner" ? "https://api.example/home" : url,
            request: { method: kind === "head" ? "HEAD" : "GET", url },
            ...(kind === "missing-start" ? {} : { timestamp: 20 }),
            ...(kind === "redirect" ? { redirectResponse: {} } : {}),
        });
        if (kind !== "no-identity" && kind !== "new-network") guard.prepareIdentity(app + "/me");
        if (kind === "committed") session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "next", url } });
        session.emit("Network.loadingFailed", {
            requestId: kind === "wrong-key" ? "other-net" : "handoff-net",
            type: "Document",
            canceled: true,
            errorText: "net::ERR_ABORTED",
            ...(kind === "missing-end" ? {} : { timestamp: kind === "stale" ? 19 : 21 }),
        });
        if (kind === "confirmed" || kind === "api") {
            if (kind === "api") {
                session.emit("Fetch.requestPaused", {
                    requestId: "api-late",
                    networkId: "handoff-net",
                    frameId: "main",
                    resourceType: "Document",
                    request: { method: "GET", url },
                });
                expect(commands.filter(({ id }) => id === "api-late")).toEqual([
                    { name: "Fetch.failRequest", id: "api-late" },
                ]);
            }
            await verifyIdentity();
            expect(() => guard.authorizeBusiness()).not.toThrow();
        } else if (kind === "wrong-key" || kind === "stale") {
            await verifyIdentity();
            expect(() => guard.authorizeBusiness()).toThrow("SSO_ORIGIN_NOT_ALLOWED");
        } else if (kind === "late-fetch") {
            session.emit("Fetch.requestPaused", {
                requestId: "late",
                networkId: "handoff-net",
                frameId: "main",
                resourceType: "Document",
                request: { method: "GET", url: app + "/me" },
            });
            session.emit("Network.requestWillBeSent", {
                requestId: "handoff-net",
                loaderId: "late-loader",
                frameId: "main",
                type: "Document",
                documentURL: app + "/me",
                request: { method: "GET", url: app + "/me" },
                timestamp: 22,
            });
            expect(commands.filter(({ id }) => id === "late")).toEqual([{ name: "Fetch.failRequest", id: "late" }]);
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        } else {
            expect(denied).toHaveBeenCalledOnce();
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        }
    } finally {
        guard.stop();
    }
});

test.each([
    "canceled",
    "missing-cancel",
    "wrong-cancel",
    "duplicate",
    "committed",
    "new-network",
    "wrong-url",
    "redirected",
    "empty-parent",
] as const)("quarantines a late Fetch only for the same pre-identity handoff with %s evidence", async (kind) => {
    const { session, guard, fulfilled, app, verifyIdentity, commands, denied } = await boundaryFixture();
    try {
        fulfilled.resolve();
        session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const url = app + "/home";
        const announce = () =>
            session.emit("Network.requestWillBeSent", {
                requestId: "handoff-net",
                loaderId: "next",
                frameId: "main",
                type: "Document",
                documentURL: url,
                request: { method: "GET", url },
                timestamp: 20,
            });
        if (kind !== "new-network") announce();
        guard.prepareIdentity(app + "/me");
        if (kind === "new-network") announce();
        const pause = () =>
            session.emit("Fetch.requestPaused", {
                requestId: "late",
                networkId: "handoff-net",
                frameId: "main",
                resourceType: "Document",
                request: { method: "GET", url: kind === "wrong-url" ? app + "/other" : url },
                ...(kind === "redirected" || kind === "empty-parent"
                    ? { redirectedRequestId: kind === "empty-parent" ? "" : "doc" }
                    : {}),
            });
        pause();
        const decisions = () => commands.filter(({ id }) => id === "late").map(({ name }) => name);
        if (kind === "new-network" || kind === "wrong-url" || kind === "redirected" || kind === "empty-parent") {
            expect(decisions()).toEqual(["Fetch.failRequest"]);
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            return;
        }
        expect(decisions()).toEqual([]);
        if (kind === "duplicate") {
            pause();
            expect(decisions()).toEqual(["Fetch.failRequest"]);
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            return;
        }
        if (kind === "committed") session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "next", url } });
        if (kind !== "missing-cancel")
            session.emit("Network.loadingFailed", {
                requestId: kind === "wrong-cancel" ? "other-net" : "handoff-net",
                type: "Document",
                canceled: true,
                errorText: "net::ERR_ABORTED",
                timestamp: 21,
            });
        if (kind === "committed") {
            expect(denied).toHaveBeenCalledOnce();
            expect(decisions()).toEqual(["Fetch.failRequest"]);
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            return;
        }
        await verifyIdentity();
        expect(decisions()).toEqual(kind === "canceled" ? ["Fetch.failRequest"] : []);
        if (kind === "canceled") {
            expect(() => guard.authorizeBusiness()).not.toThrow();
            expect(decisions()).toEqual(["Fetch.failRequest"]);
        } else {
            expect(() => guard.authorizeBusiness()).toThrow("SSO_ORIGIN_NOT_ALLOWED");
            expect(decisions()).toEqual(["Fetch.failRequest"]);
        }
    } finally {
        guard.stop();
    }
});

test.each([
    "identity",
    "business",
    "duplicate",
    "business-duplicate",
    "cross-network",
    "wrong-url",
    "wrong-method",
    "wrong-frame",
    "defined-parent",
    "response",
    "business-response",
    "business-committed",
    "business-replayed-network",
    "business-awaiting",
    "business-active",
    "committed",
    "foreign-commit",
    "replayed-network",
    "previously-held",
] as const)("settles an already-canceled handoff with %s late Fetch evidence", async (kind) => {
    const { session, guard, fulfilled, app, idp, send, verifyIdentity, commands, denied } = await boundaryFixture();
    try {
        fulfilled.resolve();
        session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const url = app + "/home";
        const networkId = "handoff-net";
        const announce = () =>
            session.emit("Network.requestWillBeSent", {
                requestId: networkId,
                loaderId: "next",
                frameId: "main",
                type: "Document",
                documentURL: url,
                request: { method: "GET", url },
                timestamp: 20,
            });
        announce();
        guard.prepareIdentity(app + "/me");
        const pause = (overrides: Record<string, unknown> = {}) =>
            session.emit("Fetch.requestPaused", {
                requestId: "late",
                networkId,
                frameId: "main",
                resourceType: "Document",
                request: { method: "GET", url },
                ...overrides,
            });
        if (kind === "previously-held") pause();
        session.emit("Network.loadingFailed", {
            requestId: networkId,
            type: "Document",
            canceled: true,
            errorText: "net::ERR_ABORTED",
            timestamp: 21,
        });
        if (kind.startsWith("business")) {
            await verifyIdentity();
            guard.authorizeBusiness();
        }
        if (kind === "committed" || kind === "foreign-commit" || kind === "business-committed")
            session.emit("Page.frameNavigated", {
                frame: { id: "main", loaderId: "next", url: kind === "foreign-commit" ? idp + "/page" : url },
            });
        if (kind === "replayed-network" || kind === "business-replayed-network") {
            announce();
            expect(denied).toHaveBeenCalledOnce();
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            return;
        }
        const decisions = () => commands.filter(({ id }) => id === "late").map(({ name }) => name);
        if (kind === "business-awaiting" || kind === "business-active") {
            const businessUrl = app + "/different";
            send("late", businessUrl, "GET", "Document", "business-net", "business-loader", businessUrl);
            if (kind === "business-active")
                session.emit("Fetch.requestPaused", {
                    requestId: "late",
                    networkId: "business-net",
                    frameId: "main",
                    resourceType: "Document",
                    request: { method: "GET", url: businessUrl },
                    responseStatusCode: 200,
                    responseHeaders: [],
                });
            pause();
            expect(decisions()).toEqual([
                "Fetch.continueRequest",
                ...(kind === "business-active" ? ["Fetch.takeResponseBodyAsStream"] : []),
                "Fetch.failRequest",
            ]);
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            return;
        }
        const overrides = {
            "wrong-url": { request: { method: "GET", url: app + "/me" } },
            "wrong-method": { request: { method: "HEAD", url } },
            "wrong-frame": { frameId: "child" },
            "defined-parent": { redirectedRequestId: "" },
            response: { responseStatusCode: 200, responseHeaders: [] },
            "business-response": { responseStatusCode: 200, responseHeaders: [] },
        };
        pause(kind in overrides ? overrides[kind as keyof typeof overrides] : undefined);
        if (kind === "identity" || kind === "business") {
            expect(decisions()).toEqual(["Fetch.failRequest"]);
            if (kind === "identity") {
                await verifyIdentity();
                expect(() => guard.authorizeBusiness()).not.toThrow();
            }
            expect(denied).not.toHaveBeenCalled();
            return;
        }
        if (kind === "duplicate" || kind === "business-duplicate" || kind === "cross-network") {
            expect(decisions()).toEqual(["Fetch.failRequest"]);
            pause(
                kind === "cross-network"
                    ? { networkId: "fresh-net", request: { method: "GET", url: app + "/me" } }
                    : undefined,
            );
        }
        expect(decisions()).toEqual(
            kind === "cross-network" ? ["Fetch.failRequest", "Fetch.failRequest"] : ["Fetch.failRequest"],
        );
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
    } finally {
        guard.stop();
    }
});

test("charges each retired unpaired handoff identifier to the existing shared budget", async () => {
    const { session, guard, fulfilled, app, denied } = await boundaryFixture();
    try {
        fulfilled.resolve();
        session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const announce = (requestId: string) =>
            session.emit("Network.requestWillBeSent", {
                requestId,
                loaderId: requestId,
                frameId: "main",
                type: "Document",
                documentURL: app + "/home",
                request: { method: "GET", url: app + "/home" },
                timestamp: 20,
            });
        const old = Array.from({ length: 40 }, (_, index) => "old-" + index);
        old.forEach(announce);
        guard.prepareIdentity(app + "/me");
        for (const requestId of old)
            session.emit("Network.loadingFailed", {
                requestId,
                type: "Document",
                canceled: true,
                errorText: "net::ERR_ABORTED",
                timestamp: 21,
            });
        expect(denied).not.toHaveBeenCalled();
        for (let index = 0; index < 16; index++) announce("pending-" + index);
        expect(denied).not.toHaveBeenCalled();
        announce("one-over-budget");
        expect(denied).toHaveBeenCalledOnce();
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
    } finally {
        guard.stop();
    }
});

test.each(["network-first", "pause-first"])(
    "keeps a redirected resource independent of old ACK and terminal in %s order",
    (order) => {
        const { lineage, decide, join, violation } = fixture(true);
        join("landing", "document-loader", "landing");
        lineage.response("landing", true);
        join("asset-first", "document-loader", "resource", "APP", true, "shared");
        const hop = { method: "GET", type: "Script", target: "APP", redirected: true } as const;
        const network = () => lineage.network("shared", { ...hop, loader: "document-loader", owner: "APP", time: 21 });
        const pause = () =>
            lineage.paused("shared", { ...hop, id: "asset-next", parent: "asset-first", admission: "resource" });
        if (order === "network-first") network();
        else pause();
        lineage.terminal("shared", 20);
        if (order === "network-first") pause();
        else network();
        expect(decide.mock.calls.map(([id, allowed]) => [id, allowed])).toEqual([
            ["landing", true],
            ["asset-first", true],
            ["asset-next", true],
        ]);
        const firstAck = decide.mock.calls[1]?.[5],
            nextAck = decide.mock.calls[2]?.[5];
        if (typeof firstAck !== "function" || typeof nextAck !== "function") throw new Error("RESOURCE_ACK_MISSING");
        firstAck();
        expect(lineage.isContinuing("asset-first")).toBe(false);
        expect(lineage.isContinuing("asset-next")).toBe(true);
        nextAck();
        expect(lineage.isContinuing("asset-next")).toBe(false);
        expect(violation).not.toHaveBeenCalled();
        lineage.close();
    },
);

/**
 * Replays initial stylesheet request digests in the two arrival orders already observed by the browser, separately
 * verifying the timing of the first continue command and the rejection result after filling begins.
 */
function initialTraffic(
    session: EventEmitter,
    id: string,
    url: string,
    options: {
        method?: string;
        type?: string;
        frame?: string;
        parent?: string;
        networkId?: string;
    } = {},
) {
    const request = { method: options.method ?? "GET", url };
    const type = options.type ?? "Stylesheet",
        frameId = options.frame ?? "main",
        networkId = options.networkId ?? "network-" + id;
    return {
        network: () =>
            session.emit("Network.requestWillBeSent", {
                requestId: networkId,
                loaderId: "login-loader",
                frameId,
                type,
                documentURL: "https://idp.example/login",
                request,
                ...(options.parent ? { redirectResponse: {} } : {}),
            }),
        fetch: () =>
            session.emit("Fetch.requestPaused", {
                requestId: id,
                networkId,
                frameId,
                resourceType: type,
                request,
                ...(options.parent ? { redirectedRequestId: options.parent } : {}),
            }),
    };
}

test.each(["fetch-first", "network-first"])("admits one hundred initial IdP reads in %s order", async (order) => {
    const { session, guard, commands, idp } = await initialBoundaryFixture();
    const reads = Array.from({ length: 100 }, (_, i) => initialTraffic(session, "read-" + i, idp + "/style-" + i));
    try {
        if (order === "network-first") for (const read of reads) read.network();
        for (const read of reads) read.fetch();
        expect(commands.filter((c) => c.name === "Fetch.continueRequest")).toHaveLength(100);
        if (order === "fetch-first") for (const read of reads) read.network();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(commands.filter((c) => c.name === "Fetch.failRequest")).toHaveLength(0);
    } finally {
        guard.stop();
    }
});

test.each(["before", "after"])("uses the phase at initial IdP Fetch receipt %s submission", async (when) => {
    const { session, guard, commands, idp } = await initialBoundaryFixture();
    const read = initialTraffic(session, "read", idp + "/stylesheet", { method: "HEAD" });
    try {
        if (when === "before") read.fetch();
        expect(commands.filter((c) => c.name === "Fetch.continueRequest")).toHaveLength(when === "before" ? 1 : 0);
        guard.prepareSubmission();
        read.network();
        if (when === "after") read.fetch();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(commands.filter((c) => c.name === "Fetch.failRequest")).toHaveLength(when === "after" ? 1 : 0);
    } finally {
        guard.stop();
    }
});

test.each(["child", "post", "app", "api", "document", "embedded", "secret", "long-parent", "missing-network"] as const)(
    "requires all initial IdP read predicates for %s",
    async (kind) => {
        const { session, guard, commands, app, idp } = await initialBoundaryFixture();
        guard.protectLoginMaterial("fixture-user", "fixture-value");
        const url =
            kind === "app"
                ? app
                : kind === "api"
                  ? "https://api.example"
                  : kind === "embedded"
                    ? "https://account@idp.example"
                    : kind === "secret"
                      ? idp + "/fixture-value"
                      : idp;
        const read = initialTraffic(session, "probe", url, {
            frame: kind === "child" ? "child" : "main",
            method: kind === "post" ? "POST" : "GET",
            type: kind === "document" ? "Document" : "Stylesheet",
            ...(kind === "long-parent" ? { parent: "x".repeat(257) } : {}),
            ...(kind === "missing-network" ? { networkId: "" } : {}),
        });
        try {
            read.fetch();
            expect(commands.filter((c) => c.name === "Fetch.continueRequest")).toHaveLength(0);
            if (kind === "app" || kind === "api" || kind === "document") {
                read.network();
                expect(commands.filter((c) => c.name === "Fetch.continueRequest")).toHaveLength(1);
            } else {
                await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
                expect(commands.filter((c) => c.name === "Fetch.failRequest")).toHaveLength(1);
            }
        } finally {
            guard.stop();
        }
    },
);

test.each(["failure", "duplicate", "stop", "redirect"] as const)(
    "settles an initial IdP read exactly once on %s",
    async (outcome) => {
        const { session, guard, commands, app, idp, scriptAck } = await initialBoundaryFixture(true);
        const read = initialTraffic(session, "script", idp + "/start", { networkId: "logical" });
        try {
            read.fetch();
            expect(commands.filter((c) => c.name === "Fetch.continueRequest" && c.id === "script")).toHaveLength(1);
            if (outcome === "duplicate") read.fetch();
            else if (outcome === "stop") guard.stop();
            else if (outcome === "failure") scriptAck.reject(new Error("fixture"));
            else {
                guard.prepareSubmission();
                const next = initialTraffic(session, "next", app + "/after", {
                    parent: "script",
                    networkId: "logical",
                });
                next.fetch();
                next.network();
                expect(commands.filter((c) => c.id === "next").map((c) => c.name)).toEqual(["Fetch.failRequest"]);
            }
            scriptAck.resolve();
            if (outcome !== "stop") await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            read.network();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(commands.filter((c) => c.id === "script").map((c) => c.name)).toEqual(["Fetch.continueRequest"]);
        } finally {
            scriptAck.resolve();
            guard.stop();
        }
    },
);

test("rejects an initial IdP read repeating the Fetch ID of an unsettled document", async () => {
    const { session, commands, guard, app, idp } = await initialBoundaryFixture();
    try {
        initialTraffic(session, "shared", app + "/initial", { type: "Document" }).fetch();
        initialTraffic(session, "shared", idp + "/style").fetch();
        expect(commands.filter((c) => c.id === "shared").map((c) => c.name)).toEqual(["Fetch.failRequest"]);
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
    } finally {
        guard.stop();
    }
});

test("counts initial IdP acknowledgments and unmatched APP events within one live budget", async () => {
    const { session, commands, guard, app, idp } = await initialBoundaryFixture();
    try {
        for (let i = 0; i < 30; i++) initialTraffic(session, "app-" + i, app + "/style").network();
        for (let i = 0; i < 89; i++) initialTraffic(session, "idp-" + i, idp + "/style").fetch();
        expect(commands.filter((c) => c.name === "Fetch.continueRequest")).toHaveLength(88);
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
    } finally {
        guard.stop();
    }
});

async function pendingIdentityHandoff(snapshot = true) {
    const f = await boundaryFixture();
    f.fulfilled.resolve();
    f.session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: f.app + "/callback" } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const network = () =>
        f.session.emit("Network.requestWillBeSent", {
            requestId: "closing-net",
            loaderId: "closing-loader",
            frameId: "main",
            timestamp: 20,
            type: "Document",
            documentURL: f.app + "/next",
            request: { url: f.app + "/next", method: "GET" },
        });
    if (snapshot) network();
    f.guard.prepareIdentity(f.app + "/me");
    if (!snapshot) network();
    const pause = () =>
        f.session.emit("Fetch.requestPaused", {
            requestId: "closing-fetch",
            networkId: "closing-net",
            frameId: "main",
            resourceType: "Document",
            request: { url: f.app + "/next", method: "GET" },
        });
    return { ...f, pause, network };
}

async function canceledBoundary() {
    const f = await boundaryFixture();
    f.fulfilled.resolve();
    f.session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: f.app + "/callback" } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.session.emit("Network.requestWillBeSent", {
        requestId: "canceled-network",
        loaderId: "next-loader",
        frameId: "main",
        timestamp: 20,
        type: "Document",
        documentURL: f.app + "/next",
        request: { url: f.app + "/next", method: "GET" },
    });
    f.guard.prepareIdentity(f.app + "/me");
    f.session.emit("Network.loadingFailed", {
        requestId: "canceled-network",
        timestamp: 21,
        type: "Document",
        canceled: true,
        errorText: "net::ERR_ABORTED",
    });
    return f;
}

test.each([
    "confirmed",
    "cancelled-id",
    "wrapped-cancelled-id",
    "embedded-protocol-error",
    "transport-failure",
    "stale",
    "not-cancelled",
    "wrong-error",
    "resource",
    "post",
    "idp",
    "redirected",
    "owner",
    "subframe",
    "nan-start",
    "infinite-start",
    "missing-start",
    "loading-finished",
] as const)("retires a network-only canceled handoff only with %s evidence", async (kind) => {
    const { session, guard, fulfilled, app, idp, commands, verifyIdentity } = await boundaryFixture();
    fulfilled.resolve();
    session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const url = (kind === "idp" ? idp : app) + "/next";
    session.emit("Network.requestWillBeSent", {
        requestId: "cancelled-handoff",
        loaderId: "next-loader",
        frameId: kind === "subframe" ? "other" : "main",
        ...(kind === "missing-start"
            ? {}
            : { timestamp: kind === "nan-start" ? NaN : kind === "infinite-start" ? Infinity : 20 }),
        type: kind === "resource" ? "Script" : "Document",
        documentURL: kind === "owner" ? idp + "/login" : url,
        request: { url, method: kind === "post" ? "POST" : "GET" },
        ...(kind === "redirected" ? { redirectResponse: {} } : {}),
    });
    guard.prepareIdentity(app + "/me");
    session.emit(kind === "loading-finished" ? "Network.loadingFinished" : "Network.loadingFailed", {
        requestId: "cancelled-handoff",
        type: kind === "resource" ? "Script" : "Document",
        canceled: kind !== "not-cancelled",
        errorText: kind === "wrong-error" ? "net::ERR_FAILED" : "net::ERR_ABORTED",
        timestamp: kind === "stale" ? 19 : 21,
    });
    try {
        if (
            kind === "confirmed" ||
            kind === "cancelled-id" ||
            kind === "wrapped-cancelled-id" ||
            kind === "embedded-protocol-error" ||
            kind === "transport-failure"
        ) {
            if (kind !== "confirmed") {
                const wire = session as unknown as {
                    send(name: string, args?: { requestId?: string }): Promise<unknown>;
                };
                const original = wire.send.bind(wire);
                wire.send = async (name, args) => {
                    const result = await original(name, args);
                    if (name === "Fetch.failRequest" && args?.requestId === "late-cancelled")
                        throw new Error(
                            kind === "cancelled-id"
                                ? "Protocol error (Fetch.failRequest): Invalid InterceptionId."
                                : kind === "wrapped-cancelled-id"
                                  ? "cdpSession.send: Protocol error (Fetch.failRequest): Invalid InterceptionId."
                                  : kind === "embedded-protocol-error"
                                    ? "TRANSPORT_FAILED Protocol error (Fetch.failRequest): Invalid InterceptionId."
                                    : "TRANSPORT_FAILED",
                        );
                    return result;
                };
            }
            await verifyIdentity();
            expect(() => guard.authorizeBusiness()).not.toThrow();
            // A canceled hop must not revive because the business phase releases the APP origin; a late Fetch must
            // still be rejected item by item.
            session.emit("Fetch.requestPaused", {
                requestId: "late-cancelled",
                networkId: "cancelled-handoff",
                frameId: "main",
                resourceType: "Document",
                request: { url, method: "GET" },
            });
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(commands.filter((c) => c.id === "late-cancelled")).toEqual([
                { name: "Fetch.failRequest", id: "late-cancelled" },
            ]);
            if (kind === "transport-failure" || kind === "embedded-protocol-error")
                await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            else {
                session.emit("Fetch.requestPaused", {
                    requestId: "business-safe",
                    networkId: "business-safe-net",
                    frameId: "main",
                    resourceType: "Script",
                    request: { url: app + "/safe", method: "GET" },
                });
                expect(commands.filter((c) => c.id === "business-safe")).toEqual([
                    { name: "Fetch.continueRequest", id: "business-safe" },
                ]);
                session.emit("Fetch.requestPaused", {
                    requestId: "late-cancelled",
                    networkId: "cancelled-handoff",
                    frameId: "main",
                    resourceType: "Document",
                    request: { url, method: "GET" },
                });
                expect(commands.filter((c) => c.id === "late-cancelled")).toHaveLength(1);
            }
        } else {
            if (kind === "stale") {
                await verifyIdentity();
                expect(() => guard.authorizeBusiness()).toThrow("SSO_ORIGIN_NOT_ALLOWED");
            }
            await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        }
    } finally {
        guard.stop();
    }
});

test.each(["fetch-first", "cancel-first"])(
    "holds the snapshotted document without continuing in %s order",
    async (order) => {
        const { session, guard, commands, verifyIdentity, pause } = await pendingIdentityHandoff();
        try {
            if (order === "fetch-first") {
                pause();
                expect(commands.filter((c) => c.id === "closing-fetch")).toEqual([]);
            }
            session.emit("Network.loadingFailed", {
                requestId: "closing-net",
                timestamp: 21,
                type: "Document",
                canceled: true,
                errorText: "net::ERR_ABORTED",
            });
            if (order === "cancel-first") pause();
            await verifyIdentity();
            expect(() => guard.authorizeBusiness()).not.toThrow();
            expect(commands.filter((c) => c.id === "closing-fetch")).toEqual([
                { name: "Fetch.failRequest", id: "closing-fetch" },
            ]);
        } finally {
            guard.stop();
        }
    },
);

test("rejects a document outside the one-time identity handoff snapshot", async () => {
    const { guard, commands, pause, app } = await pendingIdentityHandoff(false);
    try {
        guard.prepareIdentity(app + "/me");
        pause();
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        expect(commands.filter((c) => c.id === "closing-fetch")).toEqual([
            { name: "Fetch.failRequest", id: "closing-fetch" },
        ]);
    } finally {
        guard.stop();
    }
});

test.each(["stop", "timeout", "business"])("rejects a held document without cancellation proof on %s", async (end) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { guard, commands, verifyIdentity, pause } = await pendingIdentityHandoff();
    try {
        pause();
        expect(commands.filter((c) => c.id === "closing-fetch")).toEqual([]);
        if (end === "stop") guard.stop();
        else if (end === "timeout") await vi.advanceTimersByTimeAsync(15000);
        else {
            await verifyIdentity();
            expect(() => guard.authorizeBusiness()).toThrow("SSO_ORIGIN_NOT_ALLOWED");
        }
        expect(commands.filter((c) => c.id === "closing-fetch")).toEqual([
            { name: "Fetch.failRequest", id: "closing-fetch" },
        ]);
    } finally {
        guard.stop();
    }
});

test.each(["url", "method", "frame", "type", "redirect"])(
    "rejects canceled Fetch with changed %s proof",
    async (kind) => {
        const { session, guard, app, commands, verifyIdentity } = await canceledBoundary();
        try {
            await verifyIdentity();
            guard.authorizeBusiness();
            session.emit("Fetch.requestPaused", {
                requestId: "forged-late",
                networkId: "canceled-network",
                frameId: kind === "frame" ? "other" : "main",
                resourceType: kind === "type" ? "Script" : "Document",
                request: {
                    url: app + (kind === "url" ? "/changed" : "/next"),
                    method: kind === "method" ? "POST" : "GET",
                },
                ...(kind === "redirect" ? { redirectedRequestId: "old" } : {}),
            });
            await new Promise<void>((resolve) => setImmediate(resolve));
            session.emit("Fetch.requestPaused", {
                requestId: "after-forgery",
                networkId: "after-forgery-net",
                frameId: "main",
                resourceType: "Script",
                request: { url: app + "/safe", method: "GET" },
            });
            expect(commands.filter((c) => c.id === "forged-late")).toEqual([
                { name: "Fetch.failRequest", id: "forged-late" },
            ]);
            expect(commands.filter((c) => c.id === "after-forgery")).toEqual([
                { name: "Fetch.failRequest", id: "after-forgery" },
            ]);
        } finally {
            guard.stop();
        }
    },
);

test.each(["held", "canceled"])("rejects a repeated Network identifier while %s", async (stage) => {
    const { session, guard, pause, network } = await pendingIdentityHandoff();
    try {
        if (stage === "held") pause();
        else
            session.emit("Network.loadingFailed", {
                requestId: "closing-net",
                timestamp: 21,
                type: "Document",
                canceled: true,
                errorText: "net::ERR_ABORTED",
            });
        network();
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
    } finally {
        guard.stop();
    }
});

test("rejects a canceled Network identifier rebound to another Fetch identifier", async () => {
    const { session, guard, app, commands, verifyIdentity } = await canceledBoundary();
    try {
        await verifyIdentity();
        guard.authorizeBusiness();
        for (const requestId of ["first-late", "rebound-late"])
            session.emit("Fetch.requestPaused", {
                requestId,
                networkId: "canceled-network",
                frameId: "main",
                resourceType: "Document",
                request: { url: app + "/next", method: "GET" },
            });
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        expect(commands.filter((c) => c.id === "first-late" || c.id === "rebound-late")).toEqual([
            { name: "Fetch.failRequest", id: "first-late" },
            { name: "Fetch.failRequest", id: "rebound-late" },
        ]);
    } finally {
        guard.stop();
    }
});

test("keeps late canceled traffic blocked after stop and refuses identity target replacement", async () => {
    const { session, guard, app, commands } = await canceledBoundary();
    expect(() => guard.prepareIdentity(app + "/different")).toThrow("SSO_ORIGIN_NOT_ALLOWED");
    guard.stop();
    session.emit("Fetch.requestPaused", {
        requestId: "after-stop",
        networkId: "canceled-network",
        frameId: "main",
        resourceType: "Document",
        request: { url: app + "/next", method: "GET" },
    });
    expect(commands.filter((c) => c.id === "after-stop")).toEqual([{ name: "Fetch.failRequest", id: "after-stop" }]);
});

test.each(["before-identity", "before-commit"])("rejects a canceled document %s authorization", async (kind) => {
    const { session, guard, fulfilled, app } = await boundaryFixture();
    fulfilled.resolve();
    if (kind !== "before-commit")
        session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: app + "/callback" } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    session.emit("Network.requestWillBeSent", {
        requestId: "early",
        loaderId: "early-loader",
        frameId: "main",
        timestamp: 20,
        type: "Document",
        documentURL: app + "/next",
        request: { url: app + "/next", method: "GET" },
    });
    if (kind !== "before-identity") guard.prepareIdentity(app + "/me");
    session.emit("Network.loadingFailed", {
        requestId: "early",
        timestamp: 21,
        type: "Document",
        canceled: true,
        errorText: "net::ERR_ABORTED",
    });
    try {
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
    } finally {
        guard.stop();
    }
});

test("bounds canceled network identifiers within the shared authentication budget", () => {
    const { lineage, join, violation, decide } = fixture();
    join("landing", "app-loader", "landing");
    lineage.response("landing", true);
    lineage.frame("app-loader", "APP");
    const hop = { type: "Document", method: "GET", target: "APP", owner: "APP", redirected: false, time: 20 } as const;
    for (let i = 0; i < 20; i++)
        lineage.network("cancelled-" + i, { ...hop, loader: "loader-" + i, tag: "f".repeat(64) });
    lineage.prepareIdentityHandoffs();
    for (let i = 0; i < 20; i++) expect(lineage.canceledHandoff("cancelled-" + i, 21)?.kind).toBe("pending");
    // After retaining 20 cancellation identifiers, 49 new documents must trigger the original 128 budget; if
    // cancellation records are undercounted, all these requests stay in memory.
    for (let i = 0; i < 49; i++) lineage.network("new-" + i, { ...hop, loader: "new-loader-" + i });
    expect(violation).toHaveBeenCalledOnce();
    expect(decide.mock.calls.map(([id, allowed]) => [id, allowed])).toEqual([["landing", true]]);
});

test.each(["APP", "IDP"] as const)("never revives a frozen handoff after a %s frame commit", (owner) => {
    const { lineage, decide, violation, join } = fixture();
    join("landing", "app-loader", "landing");
    lineage.response("landing", true);
    lineage.frame("app-loader", "APP");
    lineage.network("old", {
        type: "Document",
        method: "GET",
        target: "APP",
        owner: "APP",
        loader: "old-loader",
        time: 20,
        redirected: false,
        tag: "old-tag",
    });
    lineage.prepareIdentityHandoffs();
    lineage.holdIdentityHandoff("old", "old-fetch", "old-tag");
    lineage.frame("old-loader", owner);
    join("identity", "identity-loader", "identity");
    lineage.frame("identity-loader", "APP");
    lineage.response("identity", true);
    expect(decide.mock.calls.filter(([id, allowed]) => id === "old-fetch" && allowed)).toEqual([]);
    expect(violation).toHaveBeenCalledOnce();
    expect(decide.mock.calls.filter(([id]) => id === "old-fetch").map((call) => call.slice(0, 2))).toEqual([
        ["old-fetch", false],
    ]);
    lineage.close();
});

/**
 * Leaves the two independent protocol events for the case to order. A network-first arrival must find the source
 * that was already fulfilled at the time, and a pause arriving later must still pass the original match check.
 */
async function identityResourceFixture(holdAcknowledgement = false) {
    const f = await boundaryFixture(holdAcknowledgement);
    const loading = { method: "GET", url: f.app + "/favicon.ico" };
    function network(requestId = "resource", overrides: Record<string, unknown> = {}) {
        f.session.emit("Network.requestWillBeSent", {
            requestId,
            timestamp: 21,
            frameId: "main",
            type: "Other",
            documentURL: f.app + "/me",
            loaderId: "identity-loader",
            request: loading,
            ...overrides,
        });
    }
    function pause(overrides: Record<string, unknown> = {}) {
        f.session.emit("Fetch.requestPaused", {
            networkId: "resource",
            requestId: "script",
            resourceType: "Other",
            frameId: "main",
            request: loading,
            ...overrides,
        });
    }
    return { ...f, network, pause };
}

async function completeLanding(f: Awaited<ReturnType<typeof identityResourceFixture>>) {
    f.fulfilled.resolve();
    f.session.emit("Page.frameNavigated", { frame: { id: "main", loaderId: "new", url: f.app + "/callback" } });
    await expect(f.guard.observedDocument("landing")).resolves.toBe(true);
}

test("waits for the proven identity resource Fetch without waiting for its continue acknowledgement", async () => {
    const f = await identityResourceFixture(true);
    try {
        await completeLanding(f);
        await f.verifyIdentity();
        f.network();
        const authorization = Promise.resolve().then(() => f.guard.authorizeBusiness());
        await Promise.resolve();
        expect(f.decisions()).toEqual([]);
        f.pause();
        await expect(authorization).resolves.toBeUndefined();
        expect(f.decisions()).toEqual(["Fetch.continueRequest"]);
        expect(f.denied).not.toHaveBeenCalled();
    } finally {
        f.scriptAck.resolve();
        f.guard.stop();
    }
});

test.each(["loader", "owner", "paused", "target", "method", "redirect", "document", "before-fulfillment"] as const)(
    "does not wait for an identity or landing resource without proven scope (%s)",
    async (missing) => {
        const f = await identityResourceFixture();
        try {
            if (missing === "before-fulfillment") f.network("resource", { loaderId: "new", documentURL: f.app });
            await completeLanding(f);
            await f.verifyIdentity();
            const variants: Record<string, Record<string, unknown>> = {
                loader: { loaderId: "unrelated-loader" },
                owner: { documentURL: f.idp + "/me" },
                target: { request: { method: "GET", url: "https://unapproved.example/favicon.ico" } },
                method: { request: { method: "POST", url: f.app + "/favicon.ico" } },
                redirect: { redirectResponse: {} },
                document: { type: "Document" },
            };
            if (missing === "paused") f.pause();
            else if (missing !== "before-fulfillment") f.network("resource", variants[missing]);
            expect(() => f.guard.authorizeBusiness()).toThrow("SSO_ORIGIN_NOT_ALLOWED");
            expect(f.decisions()).not.toContain("Fetch.continueRequest");
        } finally {
            f.guard.stop();
        }
    },
);

test.each(["mismatched-fetch", "new-proven-resource", "new-document", "stop", "deadline"] as const)(
    "fails closed without extending the authorized snapshot when %s",
    async (mode) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const f = await identityResourceFixture();
        try {
            await completeLanding(f);
            await f.verifyIdentity();
            // After the identity phase has started, advance the fake clock by 9900 milliseconds, leaving only the
            // last one hundred milliseconds before the original absolute deadline for resource pairing.
            await vi.advanceTimersByTimeAsync(9900);
            f.network();
            const authorization = Promise.resolve().then(() => f.guard.authorizeBusiness());
            const denied = expect(authorization).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
            await Promise.resolve();
            if (mode === "mismatched-fetch") f.pause({ request: { method: "HEAD", url: f.app + "/favicon.ico" } });
            if (mode === "new-proven-resource") {
                f.network("not-in-snapshot");
                f.pause();
            }
            if (mode === "new-document") f.network("not-in-snapshot", { type: "Document" });
            if (mode === "stop") f.guard.stop();
            if (mode === "deadline") {
                await vi.advanceTimersByTimeAsync(99);
                expect(f.denied).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1);
            }
            await denied;
            expect(f.decisions()).toEqual(
                mode === "new-proven-resource"
                    ? ["Fetch.continueRequest"]
                    : mode === "mismatched-fetch"
                      ? ["Fetch.failRequest"]
                      : [],
            );
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            f.guard.stop();
            vi.useRealTimers();
        }
    },
);

test("rejects a post-snapshot document aborted before its Fetch event", async () => {
    const { session, guard, commands } = await pendingIdentityHandoff(false);
    try {
        session.emit("Network.loadingFailed", {
            requestId: "closing-net",
            timestamp: 21,
            type: "Document",
            canceled: true,
            errorText: "net::ERR_ABORTED",
        });
        await expect(guard.violation).rejects.toThrow("SSO_ORIGIN_NOT_ALLOWED");
        expect(commands.filter(({ id }) => id === "closing-fetch")).toEqual([]);
    } finally {
        guard.stop();
    }
});
