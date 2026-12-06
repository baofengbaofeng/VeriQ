import { test, acknowledgeOperation, origin as testOrigin } from "../support/editor-fixture";
/**
 * VeriQ scope tests directly mount the product Provider and a real QueryClient, observing via committed
 * signals, subscription closure, and query cancellation; page tests only delay real server responses,
 * constructing no resources or replacing permission data.
 */
import {
    chooseWorkspace,
    openWorkspaceMenu,
    selectedWorkspaceId,
    signOut,
    workspaceOption,
    workspacePicker,
} from "../support/console-controls";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, request, type Request } from "@playwright/test";
import { withCleanup } from "../support/case-profile-cleanup";

/**
 * Request observation retains only this case's list request identifiers, phases, and times; stacks must also be
 * truncated with query parameters removed. Fields contain no user, credentials, request headers, or response
 * bodies, letting later real-browser evidence distinguish request ownership between the old entry and the
 * current entry.
 */
type WorkspaceOwnershipEvent = {
    kind: string;
    at: number;
    epoch: number;
    phase: string;
    fetchId?: string;
    requestId?: number;
    requestEpoch?: number;
    cursor?: boolean;
    pathname?: string;
    ownerPhase?: string;
    stack?: string[];
    signal?: string;
    outcome?: string;
};

declare global {
    /**
     * This global exists only in this case's new page, storing a bounded record of passive observation and the
     * current operation phase; it passes no data to product components, changes no query controller, and copies
     * no sensitive transport fields into the final test artifact.
     */
    interface Window {
        workspaceRequestOwnership?: {
            events: WorkspaceOwnershipEvent[];
            overflow: number;
            phase: string;
        };
    }
}

test("actual Provider preserves scopes and releases the latest committed scope", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("main")).toBeVisible();
    const appPackage = await page.goto(
        "/@fs" + fileURLToPath(new URL("../../../../web/package.json", import.meta.url)),
    );
    expect(appPackage?.status()).toBe(200);
    await expect(page.locator("body")).toContainText('"@veriq/web"');
    const result = await page.evaluate(async () => {
        const refreshPath = "/@react-refresh";
        const refresh = await import(/* @vite-ignore */ refreshPath);
        refresh.default.injectIntoGlobalHook(window);
        Object.assign(window, {
            $RefreshReg$: () => {},
            $RefreshSig$: () => (type: unknown) => type,
            __vite_plugin_react_preamble_installed__: true,
        });
        // Dependencies in the private Vite cache carry their own browser version parameters; here only the
        // actual module address is read to share the React and query context used by the product; assertions
        // always observe real component behavior rather than checking source strings.
        const source = await (await fetch("/src/features/workspaces/WorkspaceContext.tsx")).text();
        const reactPath = source.match(/from "([^"\n]+\/react\.js[^"\n]*)"/)?.[1];
        if (!reactPath) throw new Error("Missing browser React module");
        const load = (path: string) => import(/* @vite-ignore */ path);
        const { WorkspaceProvider, useWorkspace } = await load("/src/features/workspaces/WorkspaceContext.tsx");
        const React = (await load(reactPath)).default;
        const { createRoot } = (await load(reactPath.replace("/react.js", "/react-dom_client.js"))).default;
        const { flushSync } = (await load(reactPath.replace("/react.js", "/react-dom.js"))).default;
        const queryPath = source.match(/from "([^"\n]+\/@tanstack_react-query\.js[^"\n]*)"/)?.[1];
        if (!queryPath) throw new Error("Missing browser Query module");
        const { useQueryClient } = await load(queryPath);
        let scope: ReturnType<typeof useWorkspace>;
        let client: ReturnType<typeof useQueryClient>;
        const events: string[] = [];
        // Components must be defined inside the browser serialized callback, executed once per test and reusing
        // the same function identity; they must not capture modules or state from the Node test process.
        // biome-ignore lint/correctness/noComponentHookFactories: components must be defined in an isolated callback
        function Probe() {
            scope = useWorkspace();
            client = useQueryClient();
            return React.createElement("output", null, scope.selected);
        }
        const host = document.createElement("div");
        document.body.append(host);
        const root = createRoot(host);
        const render = () =>
            flushSync(() => root.render(React.createElement(WorkspaceProvider, null, React.createElement(Probe))));
        render();
        flushSync(() => scope.select("Alpha"));
        const alpha = scope.signal;
        const retained = scope.select;
        scope.subscribe(() => events.push("Alpha close"));
        alpha.addEventListener("abort", () => events.push("Alpha abort"));
        let querySignal: AbortSignal | undefined;
        const query = client
            .fetchQuery({
                queryKey: ["workspace", "Alpha", "active"],
                queryFn: ({ signal }: { signal: AbortSignal }) => {
                    querySignal = signal;
                    return new Promise((_resolve, reject) =>
                        signal.addEventListener(
                            "abort",
                            () => {
                                events.push("query abort");
                                reject(signal.reason);
                            },
                            { once: true },
                        ),
                    );
                },
            })
            .catch(() => undefined);
        client.setQueryData(["workspace", "Alpha", "cached"], "Alpha data");
        client.setQueryData(["outside"], "preserved");
        render();
        const unrelated = {
            sameSignal: scope.signal === alpha,
            alive: !alpha.aborted,
            queryAlive: querySignal !== undefined && !querySignal.aborted,
            closes: events.length,
        };
        flushSync(() => scope.select("Alpha"));
        const same = {
            signal: scope.signal === alpha,
            queryAlive: querySignal !== undefined && !querySignal.aborted,
            cached: client.getQueryData(["workspace", "Alpha", "cached"]),
            closes: events.length,
        };
        flushSync(() => scope.select("Beta"));
        await query;
        const beta = scope.signal;
        const switched = {
            selected: scope.selected,
            oldAborted: alpha.aborted,
            fresh: beta !== alpha && !beta.aborted,
            queryAborted: querySignal?.aborted,
            removed: client.getQueryCache().findAll({ queryKey: ["workspace"] }).length,
            outside: client.getQueryData(["outside"]),
            order: [...events],
        };
        flushSync(() => retained("Alpha"));
        const retainedCurrent = scope.selected;
        flushSync(() => scope.select("Gamma"));
        const latest = scope.signal;
        let finalCloses = 0;
        const close = scope.subscribe(() => {
            finalCloses++;
        });
        render();
        const latestAliveBeforeUnmount = !latest.aborted;
        flushSync(() => root.unmount());
        close();
        return {
            unrelated,
            same,
            switched,
            retainedCurrent,
            latestAliveBeforeUnmount,
            final: {
                aborted: latest.aborted,
                closes: finalCloses,
                cache: client.getQueryCache().getAll().length,
            },
        };
    });
    expect(result.unrelated).toEqual({
        sameSignal: true,
        alive: true,
        queryAlive: true,
        closes: 0,
    });
    expect(result.same).toEqual({
        signal: true,
        queryAlive: true,
        cached: "Alpha data",
        closes: 0,
    });
    expect(result.switched).toEqual({
        selected: "Beta",
        oldAborted: true,
        fresh: true,
        queryAborted: true,
        removed: 0,
        outside: "preserved",
        order: ["Alpha close", "Alpha abort", "query abort"],
    });
    expect(result.latestAliveBeforeUnmount).toBe(true);
    expect(result.final).toEqual({ aborted: true, closes: 1, cache: 0 });
    expect(result.retainedCurrent).toBe("Alpha");
});

/**
 * The three entries first complete navigation and real list queries, then trigger the existing focus refresh
 * with synthetic visibility events; after holding the current entry's new response, switch spaces and keep the
 * draft. Do not mistake requests evicted during entry handoff for a stable page refresh, and do not claim OS
 * focus acceptance.
 */
test("three GUI routes retain manual selection across real directory refetch", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const protocolEvents: WorkspaceOwnershipEvent[] = [];
    const requestIds = new WeakMap<Request, number>();
    const pendingLists = new Set<Request>();
    let requestSequence = 0;
    let protocolOverflow = 0;
    let phase = "setup";
    const observeRequest = (kind: string, original: Request) => {
        const url = new URL(original.url());
        if (original.method() !== "GET" || url.origin !== testOrigin || url.pathname !== "/api/v1/workspaces") return;
        if (kind === "request") pendingLists.add(original);
        if (kind === "requestfinished" || kind === "requestfailed") pendingLists.delete(original);
        if (!requestIds.has(original)) requestIds.set(original, ++requestSequence);
        if (protocolEvents.length >= 40) {
            protocolOverflow++;
            return;
        }
        protocolEvents.push({
            kind,
            phase,
            at: performance.now(),
            epoch: Date.now(),
            requestId: requestIds.get(original),
            requestEpoch: original.timing().startTime,
            pathname: url.pathname,
            cursor: url.searchParams.has("cursor"),
            outcome:
                kind === "requestfailed"
                    ? original.failure()?.errorText === "net::ERR_ABORTED"
                        ? "net::ERR_ABORTED"
                        : "other request failure"
                    : undefined,
        });
    };
    const requestStarted = (original: Request) => observeRequest("request", original);
    const requestFinished = (original: Request) => observeRequest("requestfinished", original);
    const requestFailed = (original: Request) => observeRequest("requestfailed", original);
    const markPhase = async (next: string) => {
        phase = next;
        await page.evaluate((value) => {
            if (window.workspaceRequestOwnership) window.workspaceRequestOwnership.phase = value;
        }, next);
    };
    await withCleanup(
        async () => {
            /**
             * Check only the string address and ordinary properties used by the list call, without reading the
             * signal accessor; forward the original arguments and this and return the original fetch Promise
             * unchanged, and listeners only observe termination and settlement without taking over cancel,
             * retry, or network responses.
             */
            await page.addInitScript(() => {
                const probe = { events: [] as WorkspaceOwnershipEvent[], overflow: 0, phase: "initial document" };
                window.workspaceRequestOwnership = probe;
                const nativeFetch = window.fetch;
                const stack = () =>
                    (new Error().stack ?? "")
                        .split("\n")
                        .slice(1, 13)
                        .map((frame) => frame.replace(/[?#][^)\s]*/g, "[query removed]").slice(0, 240));
                const record = (event: Omit<WorkspaceOwnershipEvent, "at" | "epoch" | "phase">) => {
                    if (probe.events.length >= 60) {
                        probe.overflow++;
                        return;
                    }
                    const at = performance.now();
                    probe.events.push({ ...event, at, epoch: performance.timeOrigin + at, phase: probe.phase });
                };
                window.fetch = function (this: unknown, ...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
                    const [input, init] = args;
                    if (typeof input !== "string") return Reflect.apply(nativeFetch, this, args);
                    let url: URL;
                    try {
                        url = new URL(input, location.href);
                    } catch {
                        return Reflect.apply(nativeFetch, this, args);
                    }
                    if (url.origin !== location.origin || url.pathname !== "/api/v1/workspaces")
                        return Reflect.apply(nativeFetch, this, args);
                    const method = init && Object.getOwnPropertyDescriptor(init, "method");
                    if (!method || !("value" in method) || method.value !== "GET")
                        return Reflect.apply(nativeFetch, this, args);
                    const descriptor = init && Object.getOwnPropertyDescriptor(init, "signal");
                    const signal: AbortSignal | undefined =
                        descriptor && "value" in descriptor && descriptor.value instanceof AbortSignal
                            ? descriptor.value
                            : undefined;
                    const fetchId = crypto.randomUUID();
                    const ownerPhase = probe.phase;
                    const identity = {
                        fetchId,
                        ownerPhase,
                        pathname: url.pathname,
                        cursor: url.searchParams.has("cursor"),
                    };
                    record({
                        ...identity,
                        kind: "fetch start",
                        stack: stack(),
                        signal: signal
                            ? signal.aborted
                                ? "already aborted"
                                : "own data signal"
                            : descriptor && !("value" in descriptor)
                              ? "accessor not inspected"
                              : "no AbortSignal data",
                    });
                    const aborted = () => record({ ...identity, kind: "signal abort", stack: stack() });
                    signal?.addEventListener("abort", aborted, { once: true });
                    let original: Promise<Response>;
                    try {
                        original = Reflect.apply(nativeFetch, this, args);
                    } catch (error) {
                        signal?.removeEventListener("abort", aborted);
                        record({ ...identity, kind: "fetch synchronous throw" });
                        throw error;
                    }
                    const settled = (outcome: string) => {
                        signal?.removeEventListener("abort", aborted);
                        record({ ...identity, kind: "fetch settled", outcome });
                    };
                    original.then(
                        () => settled("fulfilled"),
                        () => settled("rejected"),
                    );
                    return original;
                };
            });
            page.on("request", requestStarted);
            page.on("requestfinished", requestFinished);
            page.on("requestfailed", requestFailed);
            const setup = (await (await page.request.get("/api/v1/setup")).json()).data;
            if (!setup.initialized) {
                expect(
                    (
                        await page.request.post("/api/v1/setup", {
                            headers: { Origin: testOrigin, "X-CSRF-Token": setup.csrfToken },
                            data: {
                                installationSecret: "browser-operator-secret",
                                email: "browser-admin@example.com",
                                displayName: "Browser Administrator",
                                password: "Browser password 123!",
                            },
                        })
                    ).status(),
                ).toBe(201);
            }
            /**
             * Site initialization does not prove this case's operator exists; an independent administrator
             * session creates an active system administrator, the page must still sign in normally, and that
             * identity creates its own two spaces in the UI, avoiding a shared administrator list polluting the
             * three entries.
             */
            const actorEmail = `w2b-${randomUUID()}@example.com`;
            const administrator = await request.newContext({ baseURL: testOrigin });
            try {
                const anonymous = (await (await administrator.get("/api/v1/setup")).json()).data;
                const login = await administrator.post("/api/v1/auth/login", {
                    headers: { Origin: testOrigin, "X-CSRF-Token": anonymous.csrfToken },
                    data: { email: "browser-admin@example.com", password: "Browser password 123!" },
                });
                expect(login.status()).toBe(200);
                const session = (await login.json()).data;
                const created = await administrator.post("/api/v1/admin/users", {
                    headers: { Origin: testOrigin, "X-CSRF-Token": session.csrfToken },
                    data: {
                        email: actorEmail,
                        displayName: "Workspace operator",
                        password: "Workspace password 123!",
                        systemAdmin: true,
                    },
                });
                expect(created.status()).toBe(201);
                const actor = (await created.json()).data;
                expect(actor).toMatchObject({ email: actorEmail, disabled: false, systemAdmin: true });
            } finally {
                await administrator.dispose();
            }
            await page.goto("/login");
            await markPhase("actor login");
            await page.getByRole("textbox", { name: "Email" }).fill(actorEmail);
            await page.getByLabel("Password").fill("Workspace password 123!");
            await page.getByRole("button", { name: "Sign in" }).click();
            await expect(page.locator("dl")).toBeVisible();
            await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
            await expect(page.getByText("No Workspaces yet.", { exact: true })).toBeVisible();
            const ids: string[] = [];
            for (const name of ["Alpha", "Beta"]) {
                await page.getByRole("button", { name: "Add workspace", exact: true }).click();
                await page.getByLabel("Key").fill("w2b-" + name.toLowerCase());
                await page
                    .locator("form")
                    .filter({
                        has: page.getByRole("button", { name: "Create Workspace", exact: true }),
                    })
                    .getByRole("textbox", { name: "Name", exact: true })
                    .fill("W2B " + name);
                await page
                    .getByRole("dialog", { name: "Add workspace", exact: true })
                    .getByRole("button", { name: "Create Workspace", exact: true })
                    .click();
                await acknowledgeOperation(page, "Workspace created");
                await expect(page.getByRole("article")).toContainText("W2B " + name);
                ids.push(await selectedWorkspaceId(page));
            }
            const membership = (await (await page.request.get("/api/v1/workspaces")).json()).data;
            expect(membership.items.map((workspace: { id: string }) => workspace.id).sort()).toEqual([...ids].sort());
            expect(membership.items.map((workspace: { role: string }) => workspace.role)).toEqual(["OWNER", "OWNER"]);
            expect(membership.totalPages).toBe(1);
            const [alpha, beta] = ids;
            const rename = page.getByRole("dialog", { name: "Rename Workspace", exact: true });
            const renameButton = page.getByRole("button", { name: "Rename Workspace", exact: true });
            const firstDirectoryPage = (url: URL) =>
                url.origin === testOrigin &&
                url.pathname === "/api/v1/workspaces" &&
                url.searchParams.get("page") === "1" &&
                url.searchParams.get("size") === "100";
            for (const entry of [
                {
                    link: "Workspaces",
                    pathname: "/workspaces",
                    heading: /^Workspaces: W2B (Alpha|Beta)$/,
                    input: rename.getByRole("textbox", { name: "Name", exact: true }),
                },
                {
                    link: "Runtimes",
                    pathname: "/runtimes",
                    heading: "Runtimes",
                    input: page.getByLabel("Approval code"),
                },
                {
                    link: "Plans",
                    pathname: "/execution-plans",
                    heading: "Execution plans",
                    input: page.getByLabel("Plan name"),
                },
            ]) {
                await expect.poll(() => pendingLists.size).toBe(0);
                const navigationList =
                    new URL(page.url()).pathname !== entry.pathname
                        ? page.waitForResponse(
                              (response) =>
                                  response.request().method() === "GET" && firstDirectoryPage(new URL(response.url())),
                          )
                        : undefined;
                await markPhase(`${entry.link}:navigate before barrier`);
                await page
                    .getByRole("link", {
                        name: entry.link === "Workspaces" ? "Workspace settings" : entry.link,
                        exact: true,
                    })
                    .click();
                const heading = page.getByRole("heading", { level: 1, name: entry.heading, exact: true });
                await expect(heading).toBeVisible();
                if (navigationList) expect(await (await navigationList).finished()).toBeNull();
                const selector = workspacePicker(page);
                const input = entry.input;
                const openForm = async () => {
                    if (entry.link === "Workspaces") await renameButton.click();
                    else if (entry.link === "Runtimes") {
                        await page.getByRole("tab", { name: "Approve device", exact: true }).click();
                        await page.getByRole("button", { name: "Approve device", exact: true }).click();
                    } else await page.getByRole("button", { name: "Create plan", exact: true }).click();
                };
                const closeForm = async () => {
                    if (entry.link === "Workspaces")
                        await rename.getByRole("button", { name: "Cancel", exact: true }).click();
                    else
                        await page
                            .getByRole("dialog", {
                                name: entry.link === "Runtimes" ? "Approve a device" : "Create plan",
                                exact: true,
                            })
                            .getByRole("button", { name: "Close", exact: true })
                            .click();
                };
                await openWorkspaceMenu(page);
                await expect(workspaceOption(page, alpha)).toHaveText("W2B Alpha");
                await expect(workspaceOption(page, beta)).toHaveText("W2B Beta");
                await markPhase(`${entry.link}:prepare Alpha`);
                await chooseWorkspace(page, alpha);
                await expect(selector).toHaveAttribute("data-workspace-id", alpha);
                await expect(
                    entry.link === "Workspaces"
                        ? renameButton
                        : entry.link === "Runtimes"
                          ? page.getByRole("tab", { name: "Approve device", exact: true })
                          : page.getByRole("button", { name: "Create plan", exact: true }),
                ).toBeVisible();
                await expect.poll(() => pendingLists.size).toBe(0);
                /**
                 * Save the current entry's picker node; while holding the response only this still-connected node
                 * may be operated, so the locator cannot silently retry a new page after unmount; the input may
                 * be rebuilt with a valid space subview, but the picker and title ownership must remain.
                 */
                const ownedPicker = await selector.elementHandle();
                if (!ownedPicker) throw new Error("Stable entry Workspace picker is missing");
                const pickerIsCurrent = () =>
                    ownedPicker.evaluate(
                        (element, pathname) =>
                            element.isConnected && !!element.closest("header") && window.location.pathname === pathname,
                        entry.pathname,
                    );
                expect(await pickerIsCurrent()).toBe(true);
                let captured!: () => void;
                let release!: () => void;
                let completed!: () => void;
                const backendCompleted = new Promise<void>((resolve) => {
                    captured = resolve;
                });
                const released = new Promise<void>((resolve) => {
                    release = resolve;
                });
                const finished = new Promise<void>((resolve) => {
                    completed = resolve;
                });
                let held = false;
                let heldRequest: Request | undefined;
                const aborted: string[] = [];
                const failed = (request: import("@playwright/test").Request) => {
                    if (request.method() === "GET" && firstDirectoryPage(new URL(request.url())))
                        aborted.push(request.failure()?.errorText ?? "Unknown request failure");
                };
                const barrier = async (route: import("@playwright/test").Route) => {
                    if (held || route.request().method() !== "GET") return route.continue();
                    held = true;
                    heldRequest = route.request();
                    observeRequest("held original request", route.request());
                    let response: import("@playwright/test").APIResponse | undefined;
                    try {
                        response = await route.fetch();
                        expect(response.status()).toBe(200);
                        observeRequest("held upstream 200", route.request());
                        captured();
                        await released;
                        observeRequest("held released", route.request());
                        if (!route.request().failure()) await route.fulfill({ response });
                    } finally {
                        try {
                            await response?.dispose();
                        } finally {
                            completed();
                        }
                    }
                };
                await withCleanup(
                    async () => {
                        page.on("requestfailed", failed);
                        await page.route(firstDirectoryPage, barrier);
                        await markPhase(`${entry.link}:synthetic visible refetch`);
                        await page.evaluate(() => {
                            if (document.visibilityState !== "visible")
                                throw new Error("Visibility refetch requires a visible document");
                            const probe = window.workspaceRequestOwnership;
                            if (probe) {
                                if (probe.events.length < 60) {
                                    const at = performance.now();
                                    probe.events.push({
                                        kind: "synthetic visibilitychange",
                                        at,
                                        epoch: performance.timeOrigin + at,
                                        phase: probe.phase,
                                    });
                                } else probe.overflow++;
                            }
                            window.dispatchEvent(new Event("visibilitychange"));
                        });
                        await expect
                            .poll(() => held, {
                                message: "Current entry visibility event must start a new Workspace list GET",
                            })
                            .toBe(true);
                        await backendCompleted;
                        expect(heldRequest && pendingLists.has(heldRequest)).toBe(true);
                        expect(await pickerIsCurrent()).toBe(true);
                        await markPhase(`${entry.link}:select Beta`);
                        await ownedPicker.click();
                        await workspaceOption(page, beta).click();
                        expect(await pickerIsCurrent()).toBe(true);
                        await openForm();
                        await markPhase(`${entry.link}:write unsaved value`);
                        const unsaved = entry.link === "Runtimes" ? "ABCDEFGH2345" : "Beta unsaved " + entry.link;
                        await input.fill(unsaved);
                        await markPhase(`${entry.link}:release held list`);
                        release();
                        await finished;
                        await expect
                            .poll(() => heldRequest && !pendingLists.has(heldRequest), {
                                message: "The original held list request must finish or fail in the page",
                            })
                            .toBe(true);
                        expect(heldRequest?.failure()).toBeNull();
                        expect(aborted).toEqual([]);
                        expect(await pickerIsCurrent()).toBe(true);
                        await expect(selector).toHaveAttribute("data-workspace-id", beta);
                        await expect(input).toHaveValue(unsaved);
                        await closeForm();
                        if (entry.link === "Workspaces")
                            await expect(page.getByRole("article")).toContainText("W2B Beta");
                        await markPhase(`${entry.link}:select Alpha`);
                        await ownedPicker.click();
                        await workspaceOption(page, alpha).click();
                        await openForm();
                        await expect(input).toHaveValue(entry.link === "Workspaces" ? "W2B Alpha" : "");
                        await closeForm();
                    },
                    async () => {
                        await withCleanup(
                            async () => {
                                release();
                                if (held) await finished;
                                await page.unroute(firstDirectoryPage, barrier);
                            },
                            async () => {
                                page.off("requestfailed", failed);
                                await ownedPicker.dispose();
                            },
                        );
                    },
                );
            }
            await markPhase("Plans:session reset");
            await chooseWorkspace(page, beta);
            await page.getByRole("button", { name: "Create plan", exact: true }).click();
            await page.getByLabel("Plan name").fill("Beta unsaved Plan");
            await page
                .getByRole("dialog", { name: "Create plan", exact: true })
                .getByRole("button", { name: "Close", exact: true })
                .click();
            await signOut(page);
            await page.getByRole("textbox", { name: "Email" }).fill(actorEmail);
            await page.getByLabel("Password").fill("Workspace password 123!");
            await page.getByRole("button", { name: "Sign in" }).click();
            await expect(page.locator("dl")).toBeVisible();
            await page.getByRole("link", { name: "Plans", exact: true }).click();
            await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", alpha);
            await page.getByRole("button", { name: "Create plan", exact: true }).click();
            await expect(page.getByLabel("Plan name")).toHaveValue("");
        },
        async () => {
            let browser: { events: WorkspaceOwnershipEvent[]; overflow: number; phase: string } | null = null;
            await withCleanup(
                async () => {
                    browser = await page.evaluate(() => window.workspaceRequestOwnership ?? null);
                },
                async () => {
                    page.off("request", requestStarted);
                    page.off("requestfinished", requestFinished);
                    page.off("requestfailed", requestFailed);
                    /**
                     * First write the result directory then attach bounded observation by path, so passing
                     * scenarios retain the same file; write failures still propagate the original error.
                     */
                    const evidencePath = testInfo.outputPath("workspace-request-ownership.json");
                    const payload = Buffer.from(
                        JSON.stringify(
                            {
                                schema: "workspace-request-ownership-v1",
                                eventLimit: 100,
                                browserLimit: 60,
                                protocolLimit: 40,
                                browser,
                                protocolEvents,
                                protocolOverflow,
                                correlation:
                                    "requestId is exact protocol identity; fetchId joins require timing review.",
                            },
                            null,
                            2,
                        ),
                    );
                    await writeFile(evidencePath, payload);
                    await testInfo.attach("workspace-request-ownership.json", {
                        contentType: "application/json",
                        path: evidencePath,
                    });
                },
            );
        },
    );
});
