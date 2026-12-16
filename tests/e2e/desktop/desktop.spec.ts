import { requirePresent } from "../../../packages/contracts/src/required.ts";
import { test, expect, _electron, chromium } from "../../../apps/desktop/tests/fixtures";
import type { PlatformComponents } from "../../../packages/contracts/src/index.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, appendFile, readFile, mkdir, writeFile, realpath, readdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createRequire } from "node:module";
import { trackFixture, stopFixture } from "./lifecycle";
import { stopTestAgent } from "./agent-owner";
import { recoveryTest } from "./owned-recovery";
import { closeTestDesktop } from "./desktop-close";
import { selectDesktopWorkspace } from "./desktop-workspace";
import { signInDesktop } from "./desktop-oauth";
import { desktopApiOrigin, desktopTestProfile } from "./desktop-platform";
import { testEngine } from "./engine";
import { observeAttemptReadiness, requireUnfinishedAttempt } from "./attempt-readiness";
import { observeHeadedRun, assertHeadedStopped } from "./headed";
import { terminateRenderer, reconnectRenderer } from "./renderer-fault";
import type { RecordingEvent } from "../../../apps/desktop/src/shared/recording";
let engine: Awaited<ReturnType<typeof testEngine>>;
test.beforeAll(async () => {
    engine = await testEngine(resolve(".."));
    const desktopRequire = createRequire(resolve("package.json"));
    Object.assign(applicationEnvironment, {
        VERIQ_TEST_COMPILER_NODE: process.execPath,
        VERIQ_TEST_COMPILER_NPM: await realpath(resolve(dirname(process.execPath), "npm")),
        VERIQ_TEST_COMPILER_TSX: await realpath(desktopRequire.resolve("tsx")),
    });
    await mkdir(resolve("..", process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19"), {
        recursive: true,
    });
});
function desktopBrowser(root: string) {
    return (
        process.env.VERIQ_TEST_CHROMIUM ??
        resolve(
            root,
            ".superpowers/cache/playwright/chromium_headless_shell-1254/chrome-headless-shell-linux64",
            "chrome-headless-shell",
        )
    );
}

type WorkflowFixture = {
    profile: string;
    fixture: string;
    workspaceId: string;
    runtimeId: string;
    caseVersionId: string;
    catalogVersionId: string;
    environmentVersionId: string;
    runId: string;
};
type DesktopPage = Awaited<ReturnType<Awaited<ReturnType<typeof _electron.launch>>["firstWindow"]>>;

async function confirmDesktopOperation(page: DesktopPage, message?: string): Promise<void> {
    const result = page.getByRole("dialog", { name: "操作成功", exact: true });
    if (message) await expect(result).toContainText(message);
    await result.getByRole("button", { name: "确定", exact: true }).click();
    await expect(result).toHaveCount(0);
}

async function enrollSharedDesktopDevice(page: DesktopPage, workspaceId: string): Promise<void> {
    await page.getByLabel("共享给工作区 / Share with workspace").check();
    await page.getByRole("button", { name: "绑定设备 / Enroll device", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设备绑定 / Device enrollment", exact: true });
    await dialog.getByRole("button", { name: "发起绑定 / Enroll", exact: true }).click();
    await confirmDesktopOperation(page);
    await expect(dialog.getByTestId("enrollment-code")).toBeVisible({ timeout: 20000 });
    await dialog.getByRole("button", { name: "批准并完成绑定 / Approve binding", exact: true }).click();
    await confirmDesktopOperation(page);
    await expect
        .poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.device?.workspaceId)
        .toBe(workspaceId);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
}

async function requireWorkflow(): Promise<WorkflowFixture> {
    const evidence = resolve("..", process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19");
    const manifest = await readFile(resolve(evidence, "connected-workflow-fixture.json"), "utf8").catch((error) => {
        if (error.code === "ENOENT")
            throw new Error(
                "The real connected desktop workflow must complete in this suite before reusing its fixture",
                {
                    cause: error,
                },
            );
        throw error;
    });
    const recorded = JSON.parse(manifest);
    if (!process.env.VERIQ_DESKTOP_SUITE_ID || recorded.suiteId !== process.env.VERIQ_DESKTOP_SUITE_ID)
        throw new Error("CONNECTED_WORKFLOW_SUITE_MISMATCH");
    if (recorded.engineHash !== engine.hash) throw new Error("CONNECTED_WORKFLOW_ENGINE_MISMATCH");
    return recorded.workflow as WorkflowFixture;
}

// pw:browser diagnostics belong only to the test driver; the real Electron, control fixtures, and component browser use
// the host environment with DEBUG removed. The independent Agent then inherits Electron's clean environment, so driver
// logging options must not be passed into the business SDK.
const applicationEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== "DEBUG",
    ),
);
// Remove the OAuth probe key from the shared desktop-process environment; inject this round's key only for the shared
// editor case's dedicated loopback issuer fixture.
delete applicationEnvironment.VERIQ_TEST_OAUTH_PROBE_KEY;
// The run mode is selected explicitly only by this suite's dedicated headed profile; a mode left in the host
// environment must not silently turn other new profiles headed.
delete applicationEnvironment.VERIQ_DESKTOP_BROWSER_MODE;

/**
 * Test cleanup converges in background, window, database-fixture order, still trying to close other owned
 * resources after any step fails.
 *
 * Collected failures are finally thrown together, so one cleanup exception cannot skip releasing the database
 * lock, and a sent signal or framework return is not treated as a real process stop.
 */
async function teardownDesktop(
    electron: Awaited<ReturnType<typeof _electron.launch>> | undefined,
    profile: string,
    agentPid: number | undefined,
    server?: import("node:child_process").ChildProcess,
) {
    const failures: unknown[] = [];
    for (const step of [
        async () => {
            if (agentPid) await stopTestAgent(profile, agentPid);
        },
        async () => {
            if (electron) await closeTestDesktop(electron);
        },
        async () => {
            if (server) await stopFixture(server);
        },
    ]) {
        try {
            await step();
        } catch (error) {
            console.error("Owned fixture teardown failed:", error);
            failures.push(error);
        }
    }
    if (failures.length) throw new AggregateError(failures, "DESKTOP_TEARDOWN_FAILED");
}

/**
 * The minimal window check must launch the real packaged Electron and read state from the actual preload and
 * background.
 *
 * A browser-simulated page, a missing binary, or an absent DISPLAY cannot substitute for this product-behavior
 * test result.
 */
test("bundled desktop opens offline with strict renderer and independent Node24", async () => {
    const root = resolve(".."),
        profile = await desktopTestProfile("/tmp/veriq-t19-gui-");
    const log = resolve(
        root,
        process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19",
        "gui-window-diagnostics.log",
    );
    console.log("Launching real desktop");
    const electron = await _electron.launch({
        chromiumSandbox: true,
        executablePath: requirePresent(process.env.VERIQ_TEST_ELECTRON),
        args: [resolve(".")],
        env: {
            ...applicationEnvironment,
            VERIQ_DESKTOP_PROFILE: profile,
            VERIQ_DESKTOP_NODE: process.execPath,
            VERIQ_DESKTOP_ENGINE: engine.directory,
            VERIQ_DESKTOP_ENGINE_VERSION: engine.version,
            VERIQ_DESKTOP_BROWSER: desktopBrowser(root),
        },
    });
    console.log("Electron connected");
    electron.process().stderr?.on("data", (chunk) => void appendFile(log, chunk));
    electron.process().stdout?.on("data", (chunk) => void appendFile(log, chunk));
    let agentPid: number | undefined;
    try {
        const page = await electron.firstWindow({ timeout: 10000 });
        await page.getByLabel("语言 / Language").selectOption("zh");
        await page.getByRole("button", { name: "本机工具", exact: true }).click();
        console.log("First window connected", page.url());
        const versions = await electron.evaluate(({ BrowserWindow }) => {
            const contents = (
                BrowserWindow.getAllWindows()[0] ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            ).webContents;
            const preferences = Reflect.apply(Reflect.get(contents, "getLastWebPreferences"), contents, []) as {
                sandbox?: boolean;
            };
            return {
                electron: process.versions.electron,
                uiNode: process.versions.node,
                uiChromium: process.versions.chrome,
                sandbox: preferences.sandbox,
            };
        });
        expect(versions.sandbox).toBe(true);
        await appendFile(
            resolve(
                root,
                process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19",
                "gui-runtime-versions.json",
            ),
            JSON.stringify({ ...versions, independentNode: process.versions.node }) + "\n",
        );
        page.on("console", (message) => void appendFile(log, `renderer ${message.type()}: ${message.text()}\n`));
        page.on("pageerror", (error) => void appendFile(log, `page error: ${error.message}\n`));
        await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
        await expect
            .poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.node)
            .toBe(process.versions.node);
        expect(
            await page.evaluate(() => ({
                process: typeof Reflect.get(window, "process"),
                require: typeof Reflect.get(window, "require"),
            })),
        ).toEqual({ process: "undefined", require: "undefined" });
        const state = await page.evaluate(() => window.veriq.state());
        agentPid = state.agent?.pid;
        expect(await electron.evaluate(() => process.env.DEBUG)).toBeUndefined();
        if (agentPid)
            expect(
                (await readFile(`/proc/${agentPid}/environ`, "utf8"))
                    .split("\0")
                    .some((value) => value.startsWith("DEBUG=")),
            ).toBe(false);
        expect(state.agent?.pid).not.toBe(electron.process().pid);
        await expect(page.getByText("离线 / 未登录", { exact: true })).toBeVisible();
        for (const operation of ["run", "upload", "download"]) {
            await expect(
                page.evaluate((operation) => Reflect.apply(window.veriq.local, undefined, [{ operation }]), operation),
            ).rejects.toThrow("IPC_OPERATION_DENIED");
        }
        await page.getByRole("button", { name: "报告与历史", exact: true }).click();
        await page.getByRole("button", { name: "本机报告 / Local reports", exact: true }).click();
        expect(requirePresent(state.agent).historyCount).toBe(0);
        expect(state.agent?.workspaceId).toBeUndefined();
        await expect(page.getByRole("button", { name: "云端报告 / Cloud reports", exact: true })).toBeDisabled();
        await expect(page.getByRole("heading", { name: "历史记录 / Historical runs", exact: true })).toBeVisible();
        const history = page.getByRole("table");
        await expect(history).toBeVisible();
        await expect(history.getByRole("row")).toHaveCount(1);
        await expect(history.locator("tbody tr")).toHaveCount(0);
        await expect(page.getByText("显示第 0 至 0 条，共 0 条", { exact: true })).toBeVisible();
        await expect(
            page.getByRole("navigation", { name: "报告与历史", exact: true }).getByRole("button", { name: "下一页" }),
        ).toBeDisabled();
        await page.getByLabel("语言 / Language").selectOption("en");
        await expect(page.getByRole("heading", { name: "Reports & history", exact: true })).toBeVisible();
        await page.screenshot({
            path: resolve(
                root,
                process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19",
                "desktop-initial-1280.png",
            ),
            fullPage: true,
        });
        const forbidden = await page.evaluate(async () => {
            try {
                await Reflect.apply(window.veriq.local, undefined, [{ operation: "spawn", command: "sh" }]);
                return false;
            } catch {
                return true;
            }
        });
        expect(forbidden).toBe(true);
    } catch (error) {
        console.error("Desktop smoke primary failure:", error);
        throw error;
    } finally {
        console.log("Closing UI test process");
        await teardownDesktop(electron, profile, agentPid);
        // On failure, keep the full private profile for diagnostics; on normal exit, wait for the background
        // descriptor to disappear before cleanup, avoiding deleting a live background's lock and database. This
        // early idle smoke cleanup does not prove the lifecycle of an active Run.
        if (agentPid) {
            await expect
                .poll(async () =>
                    readFile(resolve(profile, "desktop-agent.json")).then(
                        () => false,
                        () => true,
                    ),
                )
                .toBe(true);
            await rm(profile, { recursive: true, force: true });
        }
    }
});

/**
 * The full chain prepares business inputs only through the real platform API.
 *
 * The desktop-bound independent Agent then consumes the producer candidate to generate receipts; after the
 * control plane stops, business access continues, and reports and echo must come from actual signed-package
 * execution, not injected results.
 */
test("production candidate completes the real connected desktop workflow", async ({ request }) => {
    test.setTimeout(420000);
    const root = resolve("..");
    const evidence = resolve(root, process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19");
    const profile = await desktopTestProfile("/tmp/veriq-t19-full-");
    const fixture = await mkdtemp(resolve(evidence, "service-"));
    const { spawn } = await import("node:child_process");
    const server = trackFixture(
        spawn(
            "flock",
            [
                "-n",
                "-F",
                "/tmp/veriq-t12-db.lock",
                resolve(root, "srv/.venv/bin/python"),
                resolve(root, "tests/e2e/desktop/desktop_server.py"),
                fixture,
            ],
            { cwd: root, env: applicationEnvironment, stdio: ["ignore", "pipe", "pipe"] },
        ),
    );
    server.stdout.on("data", (data) => void appendFile(resolve(evidence, "full-server.log"), data));
    server.stderr.on("data", (data) => void appendFile(resolve(evidence, "full-server.log"), data));
    let electron: Awaited<ReturnType<typeof _electron.launch>> | undefined;
    let agentPid: number | undefined;
    let workflow: WorkflowFixture;
    const origin = desktopApiOrigin;
    let csrf = "";
    async function api(path: string, method = "GET", data?: unknown) {
        const response = await request.fetch(origin + "/api/v1" + path, {
            method,
            headers: { Origin: origin, "X-CSRF-Token": csrf },
            ...(data === undefined ? {} : { data }),
        });
        expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBe(true);
        return (await response.json()).data;
    }
    try {
        await expect
            .poll(
                async () =>
                    request.get(origin + "/api/v1/setup").then(
                        (r) => r.status(),
                        () => 0,
                    ),
                { timeout: 30000 },
            )
            .toBe(200);
        csrf = (await api("/setup")).csrfToken;
        await api("/setup", "POST", {
            installationSecret: "browser-operator-secret",
            email: "desktop-admin@example.com",
            displayName: "Desktop Administrator",
            password: "Desktop password 123!",
        });
        csrf = (
            await api("/auth/login", "POST", {
                email: "desktop-admin@example.com",
                password: "Desktop password 123!",
            })
        ).csrfToken;
        const workspace = await api("/workspaces", "POST", {
            key: "desktop-actual",
            name: "Desktop actual workflow",
        });
        const base = `/workspaces/${workspace.id}`;
        electron = await _electron.launch({
            chromiumSandbox: true,
            executablePath: requirePresent(process.env.VERIQ_TEST_ELECTRON),
            args: [resolve(".")],
            env: {
                ...applicationEnvironment,
                VERIQ_DESKTOP_PROFILE: profile,
                VERIQ_DESKTOP_NODE: process.execPath,
                VERIQ_DESKTOP_ENGINE: engine.directory,
                VERIQ_DESKTOP_ENGINE_VERSION: engine.version,
                VERIQ_DESKTOP_BROWSER: desktopBrowser(root),
            },
        });
        electron.process().stderr?.on("data", (data) => void appendFile(resolve(evidence, "full-electron.log"), data));
        const page = await electron.firstWindow();
        await page.getByLabel("语言 / Language").selectOption("zh");
        await page.getByRole("button", { name: "本机工具", exact: true }).click();
        page.on(
            "pageerror",
            (error) => void appendFile(resolve(evidence, "full-electron.log"), `renderer: ${error.message}\n`),
        );
        await expect(page.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
        await expect
            .poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.node)
            .toBe(process.versions.node);
        agentPid = (await page.evaluate(() => window.veriq.state())).agent?.pid;
        await signInDesktop(requirePresent(electron), page);
        await expect(
            page.getByLabel("平台工作区 / Platform workspace").locator(`option[value="${workspace.id}"]`),
        ).toHaveCount(1);
        await selectDesktopWorkspace(page, workspace.id);
        console.log("Desktop ordinary login and workspace selected");
        await enrollSharedDesktopDevice(page, workspace.id);
        const device = requirePresent(requirePresent((await page.evaluate(() => window.veriq.state())).agent).device);
        await api(base + `/runtimes/${device.id}/trust`, "PUT", {
            trustStatus: "MANAGED",
            allowCredentialDelivery: true,
        });
        await page.getByRole("button", { name: "启动在线领取 / Start online worker", exact: true }).click();
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.online).toBe(true);
        console.log("Desktop device enrolled and actual Node24 Agent claiming");
        async function publish(kind: string, key: string, document: unknown) {
            const resource = await api(base + "/resources", "POST", {
                kind,
                key,
                name: key,
                content: { kind, document },
            });
            const path = base + `/resources/${resource.id}`;
            const preview = await api(path + "/validation-preview");
            const job = await api(path + "/validate", "POST", {
                revision: preview.revision,
                sourceHash: preview.sourceHash,
            });
            await expect
                .poll(async () => (await api(base + `/jobs/${job.id}`)).state, {
                    timeout: 90000,
                    intervals: [500, 1000],
                })
                .toBe("FINISHED");
            expect((await api(base + `/jobs/${job.id}`)).outcome).toBe("PASSED");
            const receipt = await api(base + `/jobs/${job.id}/validation-receipt`);
            expect(receipt.engineVersion).toBe(engine.version);
            const version = await api(path + "/publish", "POST", {
                revision: preview.revision,
                validationReceiptId: receipt.id,
            });
            return { resource, version };
        }
        const secret = await api(base + "/credentials", "POST", {
            secretRef: "reader",
            value: { token: "synthetic-desktop-secret" },
            allowedIdentityIds: ["reader"],
        });
        const adapter = await api(base + "/auth-adapters", "POST", {
            configuration: { kind: "HTTP_BEARER", identityPath: "/me", identityPointer: "/id" },
        });
        const environment = await publish("ENVIRONMENT", "desktop-env", {
            schemaVersion: "1.0",
            baseURL: "http://127.0.0.1:18891",
            apiBaseURL: "http://127.0.0.1:18891",
            allowedOrigins: ["http://127.0.0.1:18891"],
            locale: "en",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: adapter.versionId,
                    secretRef: "reader",
                    secretVersionId: secret.versionId,
                    allowedIdentityIds: ["reader"],
                },
            ],
        });
        const recording = await page.evaluate(
            async ({ workspaceId, resourceId, versionId }) => {
                const events: RecordingEvent[] = [];
                Reflect.set(window, "__recordingObservation", events);
                Reflect.set(
                    window,
                    "__stopRecordingObservation",
                    window.veriq.recordingEvents((event) => events.push(event)),
                );
                const { sessionId } = await window.veriq.recordingOpen({
                    workspaceId,
                    resourceId,
                    versionId,
                    target: "/recording",
                });
                await window.veriq.recordingMode(sessionId, "record");
                await window.veriq.recordingBounds(sessionId, { x: 20, y: 70, width: 500, height: 360 });
                return sessionId;
            },
            { workspaceId: workspace.id, resourceId: environment.resource.id, versionId: environment.version.id },
        );
        try {
            await expect
                .poll(() =>
                    requirePresent(electron).evaluate(({ BrowserWindow }) => {
                        const view = BrowserWindow.getAllWindows()[0]?.contentView.children[0];
                        return view?.getVisible();
                    }),
                )
                .toBe(true);
            const inspect = await electron.evaluate(async ({ BrowserWindow, WebContentsView }) => {
                const owner = BrowserWindow.getAllWindows()[0];
                const view = owner?.contentView.children.find((child) => child instanceof WebContentsView);
                if (!view || !owner) throw new Error("RECORDING_VIEW_MISSING");
                const contents = view.webContents;
                owner.focus();
                contents.focus();
                const preferences = Reflect.apply(Reflect.get(contents, "getLastWebPreferences"), contents, []) as {
                    sandbox?: boolean;
                    nodeIntegration?: boolean;
                };
                const isolated = await contents.executeJavaScript(
                    "[typeof window.veriq, typeof window.process, typeof window.require].join(':')",
                );
                return {
                    isolated,
                    distinctSession: owner.webContents.session !== contents.session,
                    persistent: contents.session.isPersistent(),
                    sandbox: preferences.sandbox,
                    nodeIntegration: preferences.nodeIntegration,
                };
            });
            expect(inspect).toEqual({
                isolated: "undefined:undefined:undefined",
                distinctSession: true,
                persistent: false,
                sandbox: true,
                nodeIntegration: false,
            });
            const click = () =>
                requirePresent(electron).evaluate(({ BrowserWindow, WebContentsView }) => {
                    const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find(
                        (child) => child instanceof WebContentsView,
                    );
                    if (!view) throw new Error("RECORDING_VIEW_MISSING");
                    view.webContents.focus();
                    for (const type of ["mouseDown", "mouseUp"] as const)
                        view.webContents.sendInputEvent({ type, x: 20, y: 20, button: "left", clickCount: 1 });
                });
            const observed = () =>
                page.evaluate(() => Reflect.get(window, "__recordingObservation") as RecordingEvent[]);
            await click();
            await expect
                .poll(async () => (await observed()).filter((event) => event.type === "click"))
                .toEqual([
                    expect.objectContaining({
                        candidates: expect.arrayContaining([
                            { locator: { by: "veriqId", value: "apply" }, matches: 1 },
                        ]),
                    }),
                ]);
            await page.evaluate((id) => window.veriq.recordingMode(id, "annotate"), recording);
            await expect
                .poll(() =>
                    requirePresent(electron).evaluate(({ BrowserWindow }) =>
                        BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.getVisible(),
                    ),
                )
                .toBe(true);
            await click();
            const currentTarget = () =>
                observed().then((events) => events.find((event) => event.type === "annotation-target"));
            await expect.poll(async () => (await currentTarget())?.actions).toContain("catalog");
            const target = await currentTarget();
            expect(target?.actions).not.toContain("captureOptions");
            await page.evaluate(
                ({ recording, id }) => window.veriq.recordingAnnotationAction(recording, id, "catalog"),
                {
                    recording,
                    id: requirePresent(target).id,
                },
            );
            await expect
                .poll(async () =>
                    (await observed()).some(
                        (event) =>
                            event.type === "annotation-action" &&
                            event.targetId === requirePresent(target).id &&
                            event.action === "catalog",
                    ),
                )
                .toBe(true);
            const activations = await electron.evaluate(({ BrowserWindow, WebContentsView }) => {
                const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find(
                    (child) => child instanceof WebContentsView,
                );
                return view?.webContents.executeJavaScript("globalThis.recordingActivations || 0");
            });
            expect(activations).toBe(1);
            expect(JSON.stringify(await observed())).not.toContain("private-form-marker");
            await expect(
                page.evaluate((id) => window.veriq.recordingNavigate(id, "https://outside.invalid/"), recording),
            ).rejects.toThrow("RECORDING_TARGET_DENIED");
        } finally {
            await page.evaluate(async (id) => {
                await window.veriq.recordingClose(id);
                Reflect.get(window, "__stopRecordingObservation")?.();
            }, recording);
        }
        await test.step("record inside Desktop, trial frozen rows, and launch the published plan", async () => {
            const recordedCatalog = await publish("ELEMENT_CATALOG", "recorded-catalog", {
                schemaVersion: "1.0",
                elements: [{ key: "apply", locator: { by: "veriqId", value: "apply" } }],
            });
            const dataset = await publish("DATASET", "recorded-data", {
                schemaVersion: "1.0",
                columns: { query: "string" },
                rows: [
                    { key: "first", values: { query: "alpha" } },
                    { key: "second", values: { query: "beta" } },
                ],
            });
            const priorRuns = new Set<string>((await api(base + "/runs")).items.map(({ id }: { id: string }) => id));
            await page.getByRole("button", { name: /浏览器测试设计|Browser test design/ }).click();
            const editor = page.getByTestId("recording-workspace");
            await editor.getByTestId("recording-title").fill("Recorded desktop workflow");
            await editor.getByTestId("recording-environment").selectOption(environment.version.id);
            await editor.getByTestId("recording-role").selectOption("reader");
            await editor.getByTestId("recording-catalog").selectOption(recordedCatalog.version.id);
            await editor.getByTestId("recording-tab-data").click();
            await editor.getByTestId("recording-dataset").selectOption(dataset.version.id);
            for (const key of ["first", "second"]) {
                await editor.getByTestId("recording-data-rows").getByRole("checkbox", { name: key }).check();
            }
            await editor.getByTestId("recording-tab-run").click();
            await editor.getByTestId("recording-runtime").selectOption(device.id);
            await editor.getByTestId("recording-browser-open").click();
            await editor.getByTestId("recording-mode-record").click();
            await editor.getByLabel(/Target path/).fill("/recording");
            await editor.getByRole("button", { name: "前往 / Go", exact: true }).click();
            await expect(editor.getByTestId("recording-current-path")).toHaveText("http://127.0.0.1:18891/recording");
            await requirePresent(electron).evaluate(({ BrowserWindow, WebContentsView }) => {
                const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find(
                    (child) => child instanceof WebContentsView,
                );
                if (!view) throw new Error("RECORDING_VIEW_MISSING");
                view.webContents.focus();
                for (const type of ["mouseDown", "mouseUp"] as const)
                    view.webContents.sendInputEvent({ type, x: 20, y: 20, button: "left", clickCount: 1 });
            });
            await editor.getByTestId("recording-tab-steps").click();
            await expect(editor.locator("summary").filter({ hasText: /\bclick\b/ })).toHaveCount(1);
            await editor.getByTestId("recording-browser-close").click();
            await editor.getByTestId("recording-tab-run").click();
            await editor.getByTestId("recording-save").click();
            await confirmDesktopOperation(page, "云端草稿已保存 / Cloud draft saved");
            await editor.getByTestId("recording-trial").click();
            await expect(editor.getByText("2/2 first-pass cases")).toBeVisible({ timeout: 120000 });
            const trial = (await api(base + "/runs")).items.find(
                ({ id, triggerKind }: { id: string; triggerKind: string }) =>
                    !priorRuns.has(id) && triggerKind === "DEBUG",
            );
            expect(trial).toBeDefined();
            const trialReport = await api(base + "/runs/" + trial.id + "/report");
            expect(
                trialReport.cases.map((item: { provenance: { rowKey: string } }) => item.provenance.rowKey).sort(),
            ).toEqual(["first", "second"]);
            await editor.getByTestId("recording-publish").click();
            await expect(editor.getByTestId("recording-suite-version")).toBeVisible({ timeout: 120000 });
            await confirmDesktopOperation(page, "用例及套件已发布 / Case and suite published");
            const suiteLabel = (await editor.getByTestId("recording-suite-version").textContent()) ?? "";
            const suiteVersionId = suiteLabel.split(" · ").at(-1);
            await editor.getByTestId("recording-launch").click();
            await expect
                .poll(
                    async () => {
                        const runs = await api(base + "/runs");
                        return runs.items.find(
                            ({ id, triggerKind }: { id: string; triggerKind: string }) =>
                                !priorRuns.has(id) && triggerKind === "HTTP_TRIGGER",
                        )?.outcome;
                    },
                    { timeout: 120000 },
                )
                .toBe("PASSED");
            const plans = await api(base + "/execution-plans");
            expect(plans.items).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        suiteVersionId,
                        environmentVersionId: environment.version.id,
                    }),
                ]),
            );
            await page.getByRole("button", { name: "工作台", exact: true }).click();
        });
        const catalog = await publish("ELEMENT_CATALOG", "desktop-catalog", {
            schemaVersion: "1.0",
            elements: [{ key: "ready", locator: { by: "veriqId", value: "ready" } }],
        });
        const testcase = await publish("CASE", "desktop-case", {
            schemaVersion: "1.0",
            caseKey: "desktop-case",
            title: "Desktop actual browser",
            kind: "READ",
            roleKey: "reader",
            catalogVersionId: catalog.version.id,
            steps: [
                {
                    id: "open",
                    action: "goto",
                    path: "/",
                    // Platform cancellation arrives with the next heartbeat; the fixture's held navigation covers at
                    // least one interval so execution stays truly cancellable.
                    timeoutMs: 30_000,
                    afterAssertions: [
                        {
                            id: "visible",
                            type: "ui",
                            severity: "BLOCK",
                            expectedSource: "Desktop business contract",
                            target: "ready",
                            operator: "visible",
                            expected: true,
                        },
                    ],
                },
            ],
        });
        const run = (await page.evaluate(
            async ({ workspaceId, caseVersionId, environmentVersionId, runtimeId }) =>
                window.veriq.cloud({
                    operation: "createRun",
                    idempotencyKey: crypto.randomUUID(),
                    params: { workspaceId },
                    data: {
                        caseVersionIds: [caseVersionId],
                        environmentVersionId,
                        roleKeys: ["reader"],
                        browsers: ["chromium"],
                        runtimeIds: [runtimeId],
                        executionLocation: "CONNECTED_LOCAL",
                        maxRetries: 0,
                    },
                }),
            {
                workspaceId: workspace.id,
                caseVersionId: testcase.version.id,
                environmentVersionId: environment.version.id,
                runtimeId: device.id,
            },
        )) as { id: string };
        await expect
            .poll(async () => (await api(base + `/runs/${run.id}`)).outcome, {
                timeout: 90000,
                intervals: [500, 1000],
            })
            .toBe("PASSED");
        const report = await api(base + `/runs/${run.id}/report`);
        expect(report.run.source).toBe("CONNECTED_LOCAL");
        expect(report.cases[0].attempts[0].facts.processStopped).toBe(true);
        await writeFile(resolve(evidence, "connected-report-summary.json"), JSON.stringify(report, null, 4) + "\n");
        await page.getByRole("button", { name: "报告与历史", exact: true }).click();
        await page.getByRole("button", { name: `查看运行 ${run.id} 的报告`, exact: true }).click();
        await expect(page.getByRole("region", { name: "运行报告", exact: true })).toBeVisible();
        await page.screenshot({ path: resolve(evidence, "desktop-connected-executed-1280.png"), fullPage: true });
        workflow = {
            profile,
            fixture,
            workspaceId: workspace.id,
            runtimeId: device.id,
            caseVersionId: testcase.version.id,
            catalogVersionId: catalog.version.id,
            environmentVersionId: environment.version.id,
            runId: run.id,
        };
    } catch (error) {
        console.error("Connected workflow primary failure:", error);
        throw error;
    } finally {
        await teardownDesktop(electron, profile, agentPid, server);
    }
    await writeFile(
        resolve(evidence, "connected-workflow-fixture.json"),
        JSON.stringify({ suiteId: process.env.VERIQ_DESKTOP_SUITE_ID, engineHash: engine.hash, workflow }, null, 4) +
            "\n",
    );
    console.log("Production candidate completed actual connected Run and retained its platform report");
});

/**
 * The recovery scenario reuses only the platform records of a real connected Run.
 *
 * Native reports, UI faults, quit-and-reopen, and platform cancellation all observe actual Agent and browser
 * lifecycles; the same Attempt's visible window and browser sandbox remain hard gates, and insufficient capability
 * must leave failure evidence rather than substituting an independent browser sample.
 */
const recoveryTitle = "connected reports and runs survive UI recovery and preserve stop evidence";
recoveryTest(recoveryTitle, async ({ request, owned }, testInfo) => {
    test.setTimeout(180000);
    const root = resolve("..");
    const evidence = resolve(root, process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19");
    const saved = await requireWorkflow();
    const { profile, fixture, workspaceId } = saved;
    const { spawn, execFile } = await import("node:child_process");
    const command = (await import("node:util")).promisify(execFile);
    owned.check();
    const server = trackFixture(
        spawn(
            "flock",
            [
                "-n",
                "-F",
                "/tmp/veriq-t12-db.lock",
                resolve(root, "srv/.venv/bin/python"),
                resolve(root, "tests/e2e/desktop/desktop_server.py"),
                fixture,
                "--resume",
            ],
            { cwd: root, env: applicationEnvironment, stdio: ["ignore", "pipe", "pipe"] },
        ),
    );
    owned.defer(() => stopFixture(server));
    server.stdout.on("data", (data) => void appendFile(resolve(evidence, "resume-server.log"), data));
    server.stderr.on("data", (data) => void appendFile(resolve(evidence, "resume-server.log"), data));
    const env = {
        ...applicationEnvironment,
        VERIQ_DESKTOP_PROFILE: profile,
        VERIQ_DESKTOP_NODE: process.execPath,
        VERIQ_DESKTOP_ENGINE: engine.directory,
        VERIQ_DESKTOP_ENGINE_VERSION: engine.version,
        VERIQ_DESKTOP_BROWSER: desktopBrowser(root),
        ...(process.env.VERIQ_TEST_HEADED_BROWSER
            ? { VERIQ_DESKTOP_HEADED_BROWSER: process.env.VERIQ_TEST_HEADED_BROWSER }
            : {}),
    };
    const launch = () =>
        owned.launch(profile, () =>
            _electron.launch({
                chromiumSandbox: true,
                executablePath: requirePresent(process.env.VERIQ_TEST_ELECTRON),
                args: [resolve(".")],
                env,
            }),
        );
    let electron: Awaited<ReturnType<typeof _electron.launch>> | undefined;
    const release = () => owned.business("release");
    const hold = () => owned.business("hold");
    const failures: unknown[] = [];
    let diagnose: (() => Promise<void>) | undefined;
    let rendererDriver: Awaited<ReturnType<typeof reconnectRenderer>> | undefined;
    try {
        await expect
            .poll(async () =>
                request.get(`${desktopApiOrigin}/api/v1/setup`).then(
                    (r) => r.status(),
                    () => 0,
                ),
            )
            .toBe(200);
        electron = await launch();
        let page = await electron.firstWindow();
        await page.getByLabel("语言 / Language").selectOption("zh");
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.pid).toBeTruthy();
        const agentPid = (await page.evaluate(() => window.veriq.state())).agent?.pid;
        if (!agentPid) throw new Error("TEST_AGENT_IDENTITY_MISMATCH");
        await owned.verifyAgent(profile, agentPid);
        await signInDesktop(requirePresent(electron), page);
        await selectDesktopWorkspace(page, workspaceId);
        const report = (id: string) =>
            page.evaluate(
                ({ workspaceId, id }) =>
                    window.veriq.cloud({ operation: "getRunReport", params: { workspaceId, runId: id } }),
                { workspaceId, id },
            ) as Promise<PlatformComponents["schemas"]["RunReportDTO"]>;
        let trackedRun: { id: string; runtimeId: string; target: typeof page } | undefined;
        let preparation: Awaited<ReturnType<typeof observeAttemptReadiness>> | { failure: string } | undefined;
        const checkpoint = async (stage: string) => {
            const target = trackedRun?.target ?? page;
            const observation: Record<string, unknown> = {
                stage,
                at: new Date().toISOString(),
                runId: trackedRun?.id,
                preparation,
            };
            try {
                const state = await target.evaluate(() => window.veriq.state());
                const agent = state.agent;
                observation.agent = agent && {
                    pid: agent.pid,
                    online: agent.online,
                    active: agent.active,
                    preparing: agent.preparing,
                    workspaceId: agent.workspaceId,
                    device: agent.device,
                    pausedReason: agent.pausedReason,
                    scratchCleanupPending: agent.scratchCleanupPending,
                    error: agent.error,
                };
                observation.hostWorkspaceId = state.workspace?.id;
            } catch {
                observation.agentUnavailable = true;
            }
            if (trackedRun) {
                try {
                    const value: PlatformComponents["schemas"]["RunReportDTO"] = await report(trackedRun.id);
                    observation.run = { id: value.run.id, state: value.run.state, outcome: value.run.outcome };
                    observation.attempts = value.cases.flatMap((item) =>
                        item.attempts.map((attempt) => ({
                            id: attempt.id,
                            runtimeId: attempt.runtimeId,
                            phase: attempt.phase,
                            outcome: attempt.outcome,
                            processStopped: attempt.facts?.processStopped,
                            processStopScope: attempt.facts?.processStopScope,
                        })),
                    );
                    observation.expectedRuntimeId = trackedRun.runtimeId;
                } catch {
                    observation.reportUnavailable = true;
                }
            }
            await appendFile(resolve(evidence, "connected-run-checkpoints.log"), JSON.stringify(observation) + "\n");
        };
        diagnose = () => checkpoint("primary-failure");
        expect((await report(saved.runId)).run.outcome).toBe("PASSED");
        await page.getByRole("button", { name: "报告与历史", exact: true }).click();
        await page.getByRole("button", { name: `查看运行 ${saved.runId} 的报告`, exact: true }).click();
        await page.getByRole("button", { name: /1 ·/ }).first().click();
        const nativeId = await electron.evaluate(({ BrowserWindow }) =>
            (
                BrowserWindow.getAllWindows()[0] ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            )
                .getNativeWindowHandle()
                .readUInt32LE()
                .toString(),
        );
        const viewerOpened = electron.waitForEvent("window");
        await page.getByRole("button", { name: "打开 Trace", exact: true }).click();
        await expect
            .poll(() =>
                command("python", [resolve(root, "tests/e2e/desktop/native_confirm.py"), nativeId]).then(
                    () => true,
                    () => false,
                ),
            )
            .toBe(true);
        const viewer = await viewerOpened;
        await expect(viewer.locator("body")).toContainText("127.0.0.1:18891");
        expect(
            await viewer.evaluate(() => ({
                bridge: typeof Reflect.get(window, "veriq"),
                node: typeof Reflect.get(window, "process"),
                require: typeof Reflect.get(window, "require"),
            })),
        ).toEqual({ bridge: "undefined", node: "undefined", require: "undefined" });
        const viewerOrigin = new URL(viewer.url()).origin;
        await viewer.screenshot({ path: resolve(evidence, "native-connected-trace.png") });
        await viewer.close();
        await expect
            .poll(() =>
                request.get(viewerOrigin).then(
                    () => false,
                    () => true,
                ),
            )
            .toBe(true);
        const exportPath = resolve(profile, "exports");
        const priorExports = (await readdir(exportPath)).sort();
        const imageOpened = electron.waitForEvent("window");
        await page.getByRole("button", { name: "预览截图", exact: true }).click();
        await expect
            .poll(() =>
                command("python", [resolve(root, "tests/e2e/desktop/native_confirm.py"), nativeId]).then(
                    () => true,
                    () => false,
                ),
            )
            .toBe(true);
        const image = await imageOpened;
        await expect
            .poll(() => image.locator("img").evaluate((element) => (element as HTMLImageElement).naturalWidth))
            .toBeGreaterThan(0);
        expect(
            await image.evaluate(() => ({
                bridge: typeof Reflect.get(window, "veriq"),
                node: typeof Reflect.get(window, "process"),
            })),
        ).toEqual({ bridge: "undefined", node: "undefined" });
        await image.screenshot({ path: resolve(evidence, "native-connected-image.png") });
        await image.close();
        await expect.poll(async () => (await readdir(exportPath)).sort()).toEqual(priorExports);
        await page.getByRole("button", { name: "预览截图", exact: true }).click();
        await expect
            .poll(() =>
                command("python", [resolve(root, "tests/e2e/desktop/native_confirm.py"), nativeId, "cancel"]).then(
                    () => true,
                    () => false,
                ),
            )
            .toBe(true);
        expect(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
        expect((await readdir(exportPath)).sort()).toEqual(priorExports);
        expect(requirePresent((await page.evaluate(() => window.veriq.state())).agent).pid).toBe(agentPid);
        await page.getByRole("button", { name: "工作台", exact: true }).click();
        const stopIdleWorker = async (target: typeof page, expectedPid: number) => {
            const state = requirePresent((await target.evaluate(() => window.veriq.state())).agent);
            expect(state.pid).toBe(expectedPid);
            expect(state.active).toBeNull();
            expect(state.preparing).toBeUndefined();
            if (trackedRun?.target === target) {
                const previous = await report(trackedRun.id);
                expect(previous.run.state).toBe("FINISHED");
                for (const item of previous.cases)
                    for (const attempt of item.attempts) expect(attempt.facts.processStopped).toBe(true);
            }
            if (state.online) {
                await target.getByRole("button", { name: "停止在线领取 / Stop online worker", exact: true }).click();
                await expect
                    .poll(async () => (await target.evaluate(() => window.veriq.state())).agent?.online)
                    .toBe(false);
                await confirmDesktopOperation(target);
            }
            expect(requirePresent((await target.evaluate(() => window.veriq.state())).agent).pid).toBe(expectedPid);
        };
        const startWorker = async (target: typeof page, expectedPid: number) => {
            owned.check();
            await target.getByRole("button", { name: "启动在线领取 / Start online worker", exact: true }).click();
            await expect.poll(async () => (await target.evaluate(() => window.veriq.state())).agent?.online).toBe(true);
            expect(requirePresent((await target.evaluate(() => window.veriq.state())).agent).pid).toBe(expectedPid);
        };
        const create = () => {
            owned.check();
            return page.evaluate(
                ({ workspaceId, caseVersionId, environmentVersionId, runtimeId }) =>
                    window.veriq.cloud({
                        operation: "createRun",
                        idempotencyKey: crypto.randomUUID(),
                        params: { workspaceId },
                        data: {
                            caseVersionIds: [caseVersionId],
                            environmentVersionId,
                            roleKeys: ["reader"],
                            browsers: ["chromium"],
                            runtimeIds: [runtimeId],
                            executionLocation: "CONNECTED_LOCAL",
                            maxRetries: 0,
                        },
                    }),
                saved,
            ) as Promise<{ id: string }>;
        };
        // Cold preparation uses the desktop startup budget. Start the original five-second business-request
        // observation only after confirming the same Attempt compiled and supervised processes are alive.
        const waitForAttemptReady = async (runId: string, runtimeId: string, profile: string, stage: string) => {
            preparation = { state: "PENDING" };
            await expect
                .poll(
                    async () => {
                        owned.check();
                        const current: PlatformComponents["schemas"]["RunReportDTO"] = await report(runId);
                        if (current.run.state === "FINISHED") throw new Error("TEST_RUN_FINISHED_DURING_PREPARATION");
                        const attempts = current.cases.flatMap((item) => item.attempts);
                        const attempt = attempts[0];
                        if (!attempt) return false;
                        if (attempts.length !== 1 || attempt.runtimeId !== runtimeId)
                            throw new Error("TEST_ATTEMPT_IDENTITY_MISMATCH");
                        try {
                            requireUnfinishedAttempt(attempt);
                            preparation = await observeAttemptReadiness(profile, attempt.id, runtimeId);
                        } catch (error) {
                            preparation = { failure: error instanceof Error ? error.message : "NON_ERROR_FAILURE" };
                            throw error;
                        }
                        return preparation.state === "RUNNING";
                    },
                    {
                        timeout: testInfo.project.timeout,
                        message: "Owned Attempt must finish preparation before business observation",
                    },
                )
                .toBe(true);
            await checkpoint(`${stage}:attempt-ready`);
        };
        const waitForBusiness = () =>
            expect
                .poll(async () => (await (await request.get("http://127.0.0.1:18891/__state")).json()).waiting)
                .toBe(1);
        const queuedRun = async (stage: string) => {
            await stopIdleWorker(page, agentPid);
            expect((await hold()).ok()).toBe(true);
            const run = await create();
            trackedRun = { id: run.id, runtimeId: saved.runtimeId, target: page };
            await checkpoint(`${stage}:queued`);
            expect((await report(run.id)).run.state).toBe("QUEUED");
            await startWorker(page, agentPid);
            await checkpoint(`${stage}:worker-started`);
            await waitForAttemptReady(run.id, saved.runtimeId, profile, stage);
            await waitForBusiness();
            const running = await report(run.id);
            expect(running.run.state).toBe("RUNNING");
            expect(running.cases[0].attempts[0].runtimeId).toBe(saved.runtimeId);
            await checkpoint(`${stage}:business-held`);
            return run;
        };
        const signIn = async () => {
            await signInDesktop(requirePresent(electron), page);
            await selectDesktopWorkspace(page, workspaceId);
        };
        // Fault recovery, quit, cancellation, and headed evidence each use a separate Run; subsequent login
        // happens only after releasing business responses, avoiding exhausting this action's budget.
        const crashed = await queuedRun("renderer-crash");
        expect((await report(crashed.id)).run.state).toBe("RUNNING");
        const recovered = await terminateRenderer(electron, root, evidence);
        const crashedWindow = electron;
        rendererDriver = await owned.acquire(
            () => reconnectRenderer(crashedWindow, profile, recovered, evidence),
            (driver) => driver.disconnect(),
        );
        page = rendererDriver.page;
        requirePresent(trackedRun).target = page;
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.pid).toBe(agentPid);
        await release();
        await signIn();
        await expect.poll(async () => (await report(crashed.id)).run.outcome, { timeout: 30000 }).toBe("PASSED");
        const crashReport = await report(crashed.id);
        expect(crashReport.cases[0].attempts[0].facts.processStopped).toBe(true);
        await checkpoint("renderer-crash:stopped");
        const quitting = await queuedRun("ui-quit");
        expect((await report(quitting.id)).run.state).toBe("RUNNING");
        diagnose = () =>
            appendFile(
                resolve(evidence, "connected-run-checkpoints.log"),
                JSON.stringify({
                    stage: "primary-failure",
                    at: new Date().toISOString(),
                    runId: quitting.id,
                    agentUnavailable: true,
                    reportUnavailable: true,
                    reason: "RENDERER_DRIVER_DISCONNECTED",
                }) + "\n",
            );
        await rendererDriver.disconnect();
        rendererDriver = undefined;
        const quit = owned.close(electron, "quit");
        await expect
            .poll(
                async () => {
                    await quit;
                    return true;
                },
                {
                    timeout: testInfo.timeout,
                    message: "Confirmed UI quit requires normal exit of the original Electron child",
                },
            )
            .toBe(true);
        electron = undefined;
        await release();
        electron = await launch();
        page = await electron.firstWindow();
        requirePresent(trackedRun).target = page;
        diagnose = () => checkpoint("primary-failure");
        await page.getByLabel("语言 / Language").selectOption("zh");
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.pid).toBe(agentPid);
        await signIn();
        await expect.poll(async () => (await report(quitting.id)).run.outcome, { timeout: 30000 }).toBe("PASSED");
        const completed = await report(quitting.id);
        expect(completed.cases[0].attempts[0].facts.processStopped).toBe(true);
        await checkpoint("ui-quit:stopped");
        const cancelled = await queuedRun("platform-cancel");
        await page.evaluate(
            ({ workspaceId, id }) =>
                window.veriq.cloud({
                    operation: "cancelRun",
                    params: { workspaceId, runId: id },
                    data: { reason: "Desktop connected cancellation acceptance" },
                }),
            { workspaceId, id: cancelled.id },
        );
        await expect.poll(async () => (await report(cancelled.id)).run.outcome, { timeout: 30000 }).toBe("CANCELLED");
        const stopped = await report(cancelled.id);
        expect(stopped.cases[0].attempts[0].facts.processStopped).toBe(true);
        await release();
        await checkpoint("platform-cancel:stopped");
        await stopIdleWorker(page, agentPid);
        const policyFailures: unknown[] = [];
        if (!process.env.VERIQ_TEST_HEADED_BROWSER) throw new Error("MATCHED_HEADED_BROWSER_REQUIRED");
        const headedBrowser = process.env.VERIQ_TEST_HEADED_BROWSER;
        const headedProfile = await desktopTestProfile("/tmp/veriq-connected-headed-");
        const headedElectron = await owned.launch(headedProfile, () =>
            _electron.launch({
                chromiumSandbox: true,
                executablePath: requirePresent(process.env.VERIQ_TEST_ELECTRON),
                args: [resolve(".")],
                env: {
                    ...env,
                    VERIQ_DESKTOP_PROFILE: headedProfile,
                    VERIQ_DESKTOP_BROWSER_MODE: "headed",
                    VERIQ_DESKTOP_BROWSER: headedBrowser,
                    VERIQ_DESKTOP_HEADED_BROWSER: headedBrowser,
                },
            }),
        );
        const headedPage = await headedElectron.firstWindow();
        await headedPage.getByLabel("语言 / Language").selectOption("zh");
        await expect.poll(async () => (await headedPage.evaluate(() => window.veriq.state())).agent?.pid).toBeTruthy();
        const headedAgentPid = (await headedPage.evaluate(() => window.veriq.state())).agent?.pid;
        if (!headedAgentPid) throw new Error("TEST_AGENT_IDENTITY_MISMATCH");
        await owned.verifyAgent(headedProfile, headedAgentPid);
        await signInDesktop(requirePresent(headedElectron), headedPage);
        await selectDesktopWorkspace(headedPage, workspaceId);
        await enrollSharedDesktopDevice(headedPage, workspaceId);
        const headedRuntimeId = requirePresent(
            requirePresent((await headedPage.evaluate(() => window.veriq.state())).agent).device,
        ).id;
        expect(headedRuntimeId).not.toBe(saved.runtimeId);
        await headedPage.evaluate(
            ({ workspaceId, runtimeId }) =>
                window.veriq.cloud({
                    operation: "updateRuntimeTrust",
                    params: { workspaceId, runtimeId },
                    data: { trustStatus: "MANAGED", allowCredentialDelivery: true },
                }),
            { workspaceId, runtimeId: headedRuntimeId },
        );
        await stopIdleWorker(headedPage, headedAgentPid);
        expect((await hold()).ok()).toBe(true);
        owned.check();
        const policyRun = (await headedPage.evaluate(
            ({ workspaceId, caseVersionId, environmentVersionId, runtimeId }) =>
                window.veriq.cloud({
                    operation: "createRun",
                    idempotencyKey: crypto.randomUUID(),
                    params: { workspaceId },
                    data: {
                        caseVersionIds: [caseVersionId],
                        environmentVersionId,
                        roleKeys: ["reader"],
                        browsers: ["chromium"],
                        runtimeIds: [runtimeId],
                        executionLocation: "CONNECTED_LOCAL",
                        maxRetries: 0,
                    },
                }),
            { ...saved, runtimeId: headedRuntimeId },
        )) as { id: string };
        trackedRun = { id: policyRun.id, runtimeId: headedRuntimeId, target: headedPage };
        await checkpoint("headed:queued");
        expect((await report(policyRun.id)).run.state).toBe("QUEUED");
        await startWorker(headedPage, headedAgentPid);
        await checkpoint("headed:worker-started");
        await waitForAttemptReady(policyRun.id, headedRuntimeId, headedProfile, "headed");
        await waitForBusiness();
        const running = await report(policyRun.id);
        expect(running.run.state).toBe("RUNNING");
        await checkpoint("headed:business-held");
        const attemptId = running.cases[0].attempts[0].id;
        expect(running.cases[0].attempts[0].runtimeId).toBe(headedRuntimeId);
        const config = await readFile(resolve(headedProfile, "agent/work", attemptId, "playwright.config.mjs"), "utf8");
        const actual = JSON.parse(config.slice("export default ".length, config.lastIndexOf(";")));
        await writeFile(
            resolve(evidence, "online-process-policy.json"),
            JSON.stringify(
                {
                    runId: policyRun.id,
                    attemptId,
                    runtimeId: headedRuntimeId,
                    agentPid: headedAgentPid,
                    use: actual.use,
                },
                null,
                4,
            ) + "\n",
        );
        try {
            expect(actual.use).toMatchObject({ headless: false, launchOptions: { chromiumSandbox: true } });
            expect(actual.use.launchOptions.args ?? []).not.toContain("--no-sandbox");
        } catch (error) {
            console.error("Connected Attempt sandbox acceptance failed:", error);
            policyFailures.push(error);
        }
        let headed: Awaited<ReturnType<typeof observeHeadedRun>> | undefined;
        try {
            headed = await observeHeadedRun(headedProfile, headedAgentPid, headedBrowser, evidence, "agent");
            expect(headed.attemptId).toBe(attemptId);
        } catch (error) {
            console.error("Same-Attempt headed acceptance failed:", error);
            policyFailures.push(error);
        } finally {
            await release();
        }
        if (headed) {
            await expect.poll(async () => (await report(policyRun.id)).run.outcome, { timeout: 30000 }).toBe("PASSED");
            const policyReport = await report(policyRun.id);
            expect(policyReport.cases[0].attempts[0].id).toBe(headed.attemptId);
            expect(policyReport.cases[0].attempts[0].runtimeId).toBe(headedRuntimeId);
            await writeFile(
                resolve(evidence, "connected-headed-report.json"),
                JSON.stringify(policyReport, null, 4) + "\n",
            );
            await assertHeadedStopped(
                headedProfile,
                headed,
                policyReport.cases[0].attempts[0].facts.processStopped,
                evidence,
                "agent",
            );
            await checkpoint("headed:stopped");
            await stopIdleWorker(headedPage, headedAgentPid);
        }
        await writeFile(
            resolve(evidence, "connected-recovery-summary.json"),
            JSON.stringify(
                {
                    original: saved.runId,
                    crashed: crashReport,
                    reopened: completed,
                    cancelled: stopped,
                    policyRunId: policyRun.id,
                },
                null,
                4,
            ) + "\n",
        );
        if (policyFailures.length) throw new AggregateError(policyFailures, "CONNECTED_BROWSER_POLICY_NOT_VERIFIED");
    } catch (error) {
        console.error("Connected recovery primary failure:", error);
        failures.push(error);
        try {
            owned.check();
            await diagnose?.();
        } catch (diagnosticError) {
            console.error("Connected recovery checkpoint failed:", diagnosticError);
        }
    }
    if (failures.length) throw new AggregateError(failures, "CONNECTED_DESKTOP_RECOVERY_FAILED");
});

/**
 * While disconnected, only clearly marked historical-compatibility records are read.
 *
 * Old pass results still show the blocking gate; cross-workspace history, retired write operations, remote pages, and
 * duplicate backgrounds stay rejected. The synthetic old-format records here only verify authorized read compatibility;
 * actual new Run evidence comes from the preceding real connected execution, and fixture data is not treated as
 * a receipt.
 */
test("retained historical compatibility reports remain read-only while disconnected", async ({ request }) => {
    const root = resolve(".."),
        evidence = resolve(root, process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19");
    const { profile, workspaceId } = await requireWorkflow();
    await expect(request.get(`${desktopApiOrigin}/api/v1/setup`)).rejects.toThrow();
    const { seedHistoricalReports } = await import("./historical-profile");
    const historical = await seedHistoricalReports(profile, workspaceId);
    const env = {
        ...applicationEnvironment,
        VERIQ_DESKTOP_PROFILE: profile,
        VERIQ_DESKTOP_NODE: process.execPath,
        VERIQ_DESKTOP_ENGINE: engine.directory,
        VERIQ_DESKTOP_ENGINE_VERSION: engine.version,
        VERIQ_DESKTOP_BROWSER: desktopBrowser(root),
    };
    const electron = await _electron.launch({
        chromiumSandbox: true,
        executablePath: requirePresent(process.env.VERIQ_TEST_ELECTRON),
        args: [resolve(".")],
        env,
    });
    let agentPid: number | undefined;
    try {
        const page = await electron.firstWindow();
        await page.getByLabel("语言 / Language").selectOption("zh");
        const errors: string[] = [],
            assets: { url: string; status: number }[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
            if (message.type() === "error") errors.push(message.text());
        });
        page.on("response", (response) => assets.push({ url: response.url(), status: response.status() }));
        await page.reload();
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.pid).toBeTruthy();
        const state = await page.evaluate(() => window.veriq.state());
        agentPid = requirePresent(state.agent).pid;
        expect(requirePresent(state.agent).workspaceId).toBe(workspaceId);
        await page.getByRole("button", { name: "本机工具", exact: true }).click();
        const history = (await page.evaluate(
            (workspaceId) =>
                window.veriq.local({ operation: "historyPage", workspaceId, query: { page: 1, size: 25 } }),
            workspaceId,
        )) as { items: { id: string }[] };
        expect(history.items.map((item) => item.id)).toContain(historical.runId);
        expect(history.items.map((item) => item.id)).not.toContain(historical.foreignRunId);
        const header = ({ runId, workspaceId }: { runId: string; workspaceId: string }) =>
            window.veriq.local({ operation: "reportHeader", workspaceId, runId });
        const local = (await page.evaluate(header, { workspaceId, runId: historical.runId })) as {
            run: { source: string };
            gateNow: unknown;
        };
        expect(local.run.source).toBe("OFFLINE_IMPORT");
        expect(local.gateNow).toEqual({
            passed: false,
            reasons: ["OFFLINE_IMPORT", "REVOCATION_UNKNOWN", "RESULT_AUTHENTICITY_UNVERIFIED"],
        });
        await expect(page.evaluate(header, { workspaceId, runId: historical.foreignRunId })).rejects.toThrow(
            "LOCAL_RUN_NOT_FOUND",
        );
        await expect(
            page.evaluate(
                (workspaceId) => window.veriq.local({ operation: "select", workspaceId }),
                historical.foreignWorkspaceId,
            ),
        ).rejects.toThrow("LOCAL_WORKSPACE_UNAVAILABLE");
        for (const operation of ["run", "upload", "download"]) {
            await expect(
                page.evaluate((operation) => Reflect.apply(window.veriq.local, undefined, [{ operation }]), operation),
            ).rejects.toThrow("IPC_OPERATION_DENIED");
        }
        await expect(
            page.evaluate(() => Reflect.apply(window.veriq.cloud, undefined, [{ operation: "createBundle" }])),
        ).rejects.toThrow("IPC_OPERATION_DENIED");
        expect(requirePresent((await page.evaluate(() => window.veriq.state())).agent).historyCount).toEqual(
            requirePresent(state.agent).historyCount,
        );
        await page.getByRole("button", { name: "报告与历史", exact: true }).click();
        await page.getByRole("button", { name: "本机报告 / Local reports", exact: true }).click();
        await page.getByRole("button", { name: historical.runId, exact: true }).first().click();
        const report = page.getByRole("region", { name: "运行报告", exact: true });
        await expect(report).toBeVisible();
        await expect(report).toContainText("OFFLINE_IMPORT, REVOCATION_UNKNOWN, RESULT_AUTHENTICITY_UNVERIFIED");
        expect(
            await page.evaluate(() =>
                fetch("https://example.com/").then(
                    () => false,
                    () => true,
                ),
            ),
        ).toBe(true);
        expect(assets.length).toBeGreaterThan(0);
        expect(assets.every((asset) => asset.url.startsWith("veriq://app/") && asset.status === 200)).toBe(true);
        expect(errors.filter((error) => !error.includes("https://example.com/"))).toEqual([]);
        await page.screenshot({ path: resolve(evidence, "desktop-historical-readonly.png"), fullPage: true });
        await writeFile(
            resolve(evidence, "historical-readonly-observation.json"),
            JSON.stringify(
                {
                    source: "explicit historical compatibility fixture",
                    runId: historical.runId,
                    assets,
                    gate: local.gateNow,
                },
                null,
                4,
            ) + "\n",
        );
        const { spawn, execFile } = await import("node:child_process");
        const command = (await import("node:util")).promisify(execFile);
        const secondary = spawn(requirePresent(process.env.VERIQ_TEST_ELECTRON), [resolve(".")], {
            env,
            stdio: "ignore",
        });
        await expect.poll(() => secondary.exitCode).toBe(0);
        expect(requirePresent((await page.evaluate(() => window.veriq.state())).agent).pid).toBe(agentPid);
        expect(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
        const nativeId = await electron.evaluate(({ BrowserWindow }) =>
            (
                BrowserWindow.getAllWindows()[0] ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            )
                .getNativeWindowHandle()
                .readUInt32LE()
                .toString(),
        );
        await electron.evaluate(({ BrowserWindow }) =>
            (
                BrowserWindow.getAllWindows()[0] ??
                (() => {
                    throw new Error("Missing test fixture");
                })()
            ).close(),
        );
        await expect
            .poll(() =>
                command("python", [resolve(root, "tests/e2e/desktop/native_confirm.py"), nativeId]).then(
                    () => true,
                    () => false,
                ),
            )
            .toBe(true);
        expect(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
        expect(() => process.kill(requirePresent(agentPid), 0)).not.toThrow();
    } catch (error) {
        console.error("Historical reader primary failure:", error);
        throw error;
    } finally {
        await teardownDesktop(electron, profile, agentPid);
    }
});

/**
 * Creating, JSON-saving, compiling, and publishing in the online shared editor are triggered by real windows, while the
 * background keeps consuming the same production candidate.
 *
 * The AI page only reads configuration and disabled state; it configures no model key, calls no external
 * provider, and does not replace actual validation receipts.
 */
test("shared cloud editor publishes through the desktop host transport", async ({ request }) => {
    test.setTimeout(120000);
    const root = resolve(".."),
        evidence = resolve(root, process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19");
    const { profile, fixture } = await requireWorkflow();
    const { spawn } = await import("node:child_process");
    const oauthProbeKey = randomUUID();
    const server = trackFixture(
        spawn(
            "flock",
            [
                "-n",
                "-F",
                "/tmp/veriq-t12-db.lock",
                resolve(root, "srv/.venv/bin/python"),
                resolve(root, "tests/e2e/desktop/desktop_server.py"),
                fixture,
                "--resume",
            ],
            {
                cwd: root,
                env: { ...applicationEnvironment, VERIQ_TEST_OAUTH_PROBE_KEY: oauthProbeKey },
                stdio: ["ignore", "pipe", "pipe"],
            },
        ),
    );
    server.stdout.on("data", (data) => void appendFile(resolve(evidence, "cloud-editor-server.log"), data));
    server.stderr.on("data", (data) => void appendFile(resolve(evidence, "cloud-editor-server.log"), data));
    let electron: Awaited<ReturnType<typeof _electron.launch>> | undefined, agentPid: number | undefined;
    try {
        await expect
            .poll(async () =>
                request.get(`${desktopApiOrigin}/api/v1/setup`).then(
                    (r) => r.status(),
                    () => 0,
                ),
            )
            .toBe(200);
        electron = await _electron.launch({
            chromiumSandbox: true,
            executablePath: requirePresent(process.env.VERIQ_TEST_ELECTRON),
            args: [resolve(".")],
            env: {
                ...applicationEnvironment,
                VERIQ_DESKTOP_PROFILE: profile,
                VERIQ_DESKTOP_NODE: process.execPath,
                VERIQ_DESKTOP_ENGINE: engine.directory,
                VERIQ_DESKTOP_ENGINE_VERSION: engine.version,
                VERIQ_DESKTOP_BROWSER: desktopBrowser(root),
            },
        });
        const page = await electron.firstWindow();
        const assets: { url: string; status: number; contentType: string }[] = [];
        const isTypeScriptWorker = (url: string) => /^veriq:\/\/app\/assets\/ts\.worker-[^/?]+\.js$/.test(url);
        const workers = new Set(page.workers().filter((worker) => isTypeScriptWorker(worker.url())));
        page.on("response", (response) =>
            assets.push({
                url: response.url(),
                status: response.status(),
                contentType: response.headers()["content-type"] ?? "",
            }),
        );
        page.on("worker", (worker) => {
            if (isTypeScriptWorker(worker.url())) workers.add(worker);
        });
        await page.getByLabel("语言 / Language").selectOption("zh");
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.pid).toBeTruthy();
        agentPid = requirePresent((await page.evaluate(() => window.veriq.state())).agent).pid;
        await signInDesktop(requirePresent(electron), page);
        // The main process records only a digest of the Bearer used by the real employee request, passes headers
        // through unchanged, and the issuer fixture holds the token's original value.
        const sentEmployee = await electron.evaluateHandle(({ session }, origin) => {
            const network = session.fromPartition("persist:veriq-host");
            const { createHash } = process.getBuiltinModule("node:crypto");
            let accessDigest: string | undefined;
            network.webRequest.onBeforeSendHeaders({ urls: [`${origin}/api/v1/*`] }, (details, callback) => {
                const value = Object.entries(details.requestHeaders).find(
                    ([name]) => name.toLowerCase() === "authorization",
                )?.[1];
                if (typeof value === "string" && value.startsWith("Bearer ")) {
                    accessDigest ??= createHash("sha256").update(value.slice("Bearer ".length)).digest("hex");
                }
                callback({ requestHeaders: details.requestHeaders });
            });
            return {
                digest: () => {
                    if (!accessDigest) throw new Error("OAUTH_EMPLOYEE_REQUEST_NOT_OBSERVED");
                    return accessDigest;
                },
                close: () => {
                    network.webRequest.onBeforeSendHeaders(null);
                    accessDigest = undefined;
                },
            };
        }, desktopApiOrigin);
        const workspaceId = requirePresent(
            requirePresent((await page.evaluate(() => window.veriq.state())).agent).device,
        ).workspaceId;
        await expect(
            page.getByLabel("平台工作区 / Platform workspace").locator(`option[value="${workspaceId}"]`),
        ).toHaveCount(1);
        await selectDesktopWorkspace(page, workspaceId);
        await page.getByRole("button", { name: "启动在线领取 / Start online worker", exact: true }).click();
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.online).toBe(true);
        await page.getByLabel("语言 / Language").selectOption("en");
        await page.getByRole("button", { name: "Cloud resources", exact: true }).click();
        const key = "desktop-ui-" + Date.now();
        const create = page
            .locator("form")
            .filter({ has: page.getByRole("button", { name: "Create resource", exact: true }) });
        await create.getByLabel("Key", { exact: true }).fill(key);
        await create.getByLabel("Name", { exact: true }).fill("Actual desktop UI case");
        await create.getByRole("button", { name: "Create resource", exact: true }).click();
        const acknowledge = async (message: string) => {
            const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
            await expect(result).toContainText(message);
            await result.getByRole("button", { name: "OK", exact: true }).click();
            await expect(result).toBeHidden();
        };
        await acknowledge("Resource created");
        const article = page.getByRole("article");
        await article.getByRole("button", { name: "JSON source", exact: true }).click();
        const editor = article
            .locator(".vq-monaco")
            .filter({ has: page.getByRole("textbox", { name: "JSON source", exact: true }) });
        const context = editor.locator(".native-edit-context");
        const contextState = () =>
            context.evaluate((element) => {
                const edit = (
                    element as HTMLElement & {
                        editContext: { text: string; selectionStart: number; selectionEnd: number };
                    }
                ).editContext;
                return {
                    text: edit.text,
                    start: edit.selectionStart,
                    end: edit.selectionEnd,
                    focused: document.activeElement === element,
                    documentFocused: document.hasFocus(),
                };
            });
        const nativeWindow = await electron.browserWindow(page);
        await nativeWindow.evaluate((window) => {
            window.show();
            window.focus();
            window.webContents.focus();
        });
        await editor.locator(".view-lines").click();
        await page.keyboard.press("ControlOrMeta+A");
        await expect
            .poll(async () => {
                const selected = await contextState();
                return (
                    selected.text.length > 0 &&
                    selected.focused &&
                    selected.documentFocused &&
                    selected.start === 0 &&
                    selected.end === selected.text.length
                );
            })
            .toBe(true);
        const initialSelection = await contextState();
        console.log("Native editor initial selection:", JSON.stringify(initialSelection));
        await expect
            .poll(() =>
                nativeWindow.evaluate((window) => ({
                    window: window.isFocused(),
                    contents: window.webContents.isFocused(),
                })),
            )
            .toEqual({ window: true, contents: true });
        const text = JSON.stringify(
            {
                kind: "CASE",
                document: {
                    schemaVersion: "1.0",
                    caseKey: key,
                    title: "Actual desktop UI case",
                    kind: "READ",
                    roleKey: "reader",
                    catalogVersionId: (await requireWorkflow()).catalogVersionId,
                    steps: [
                        {
                            id: "open",
                            action: "goto",
                            path: "/",
                            afterAssertions: [
                                {
                                    id: "visible",
                                    type: "ui",
                                    severity: "BLOCK",
                                    expectedSource: "Desktop business contract",
                                    target: "ready",
                                    operator: "visible",
                                    expected: true,
                                },
                            ],
                        },
                    ],
                },
            },
            null,
            4,
        );
        const priorClipboard = await electron.evaluate(({ clipboard }) => clipboard.readText());
        try {
            await electron.evaluate(({ clipboard }, text) => clipboard.writeText(text), text);
            expect(await electron.evaluate(({ clipboard }) => clipboard.readText())).toBe(text);
            await page.keyboard.press("ControlOrMeta+V");
            console.log("Native editor after paste:", JSON.stringify(await contextState()));
            // EditContext retains only lines covered by the main selection, and a collapsed cursor after paste
            // cannot prove the full text; truly reselect everything, then verify the complete content and selection.
            await page.keyboard.press("ControlOrMeta+A");
            await expect.poll(contextState).toEqual({
                text,
                start: 0,
                end: text.length,
                focused: true,
                documentFocused: true,
            });
            console.log("Native editor verified full selection:", JSON.stringify(await contextState()));
        } finally {
            await electron.evaluate(({ clipboard }, text) => clipboard.writeText(text), priorClipboard);
        }
        await article.getByRole("button", { name: "Apply JSON", exact: true }).click();
        await expect(page.getByText("Unapplied JSON changes")).toHaveCount(0);
        await article.getByRole("button", { name: "Visual form", exact: true }).click();
        await article.getByRole("button", { name: "Save draft", exact: true }).click();
        await acknowledge("Saved");
        await article.getByRole("button", { name: "Compile and validate", exact: true }).click();
        await expect(page.getByRole("dialog", { name: "Operation succeeded", exact: true })).toContainText(
            "Compilation validated",
            { timeout: 45000 },
        );
        await acknowledge("Compilation validated");
        await article.getByRole("button", { name: "Publish version", exact: true }).click();
        await acknowledge("Version published");
        // The page shows the published version identity; the current employee then looks up the corresponding resource
        // through the desktop host to verify the same immutable version's digest.
        const publishedResources = (await page.evaluate(
            ({ workspaceId, key }) =>
                window.veriq.cloud({ operation: "listResources", params: { workspaceId }, query: { key } }),
            { workspaceId, key },
        )) as PlatformComponents["schemas"]["ResourceDTOPageEnvelope"]["data"];
        expect(publishedResources.items).toHaveLength(1);
        const resource = requirePresent(publishedResources.items[0]);
        expect(resource).toMatchObject({ key, workspaceId, status: "PUBLISHED" });
        const versionId = resource.latestVersionId;
        if (!versionId) throw new Error("PUBLISHED_VERSION_NOT_FOUND");
        expect(versionId).toMatch(/^[0-9a-f-]{36}$/);
        const version = (await page.evaluate((params) => window.veriq.cloud({ operation: "getVersion", params }), {
            workspaceId,
            resourceId: resource.id,
            versionId,
        })) as PlatformComponents["schemas"]["ResourceVersionDTO"];
        expect(version).toMatchObject({ id: versionId, resourceId: resource.id, workspaceId, versionNo: 1 });
        expect(version.sha256).toMatch(/^[0-9a-f]{64}$/);
        await expect(article.getByRole("combobox", { name: "Base version", exact: true })).toHaveValue(
            `v1 · ${versionId}`,
        );
        const publication = `v${version.versionNo} · ${version.id} · ${version.sha256}`;
        const files = article.getByRole("table", { name: "Retained file", exact: true });
        await files
            .getByRole("row")
            .filter({ has: page.getByRole("cell", { name: `cases/${versionId}.test.ts`, exact: true }) })
            .getByRole("button", { name: "View source", exact: true })
            .click();
        const source = page.getByRole("dialog", { name: "View source", exact: true });
        const generated = source.locator(".vq-monaco");
        await expect(generated).toBeVisible();
        await expect(generated).toContainText("import");
        await expect(generated).toHaveAttribute("data-mode-id", "typescript");
        await expect.poll(() => page.workers().some((worker) => workers.has(worker))).toBe(true);
        const worker = requirePresent(page.workers().find((worker) => workers.has(worker)));
        await expect
            .poll(() =>
                worker.evaluate(() => ({
                    location: self.location.href,
                    handler: typeof self.onmessage,
                })),
            )
            .toEqual({ location: worker.url(), handler: "function" });
        await expect
            .poll(() =>
                assets.some(
                    (asset) =>
                        asset.url === worker.url() &&
                        asset.status === 200 &&
                        /^(?:text|application)\/javascript(?:;|$)/i.test(asset.contentType),
                ),
            )
            .toBe(true);
        const workerObservation = await worker.evaluate(() => ({
            location: self.location.href,
            handler: typeof self.onmessage,
        }));
        await page.screenshot({ path: resolve(evidence, "desktop-cloud-published.png"), fullPage: true });
        await appendFile(
            resolve(evidence, "cloud-editor-publications.jsonl"),
            JSON.stringify({ key, publication, workspaceId, assets, workerObservation }) + "\n",
        );
        await source.getByRole("button", { name: "Close", exact: true }).click();
        await page
            .getByRole("dialog")
            .filter({ has: article })
            .getByRole("button", { name: "Close", exact: true })
            .click();
        await page.getByRole("button", { name: "AI assistance", exact: true }).click();
        await expect(
            page.getByText("No providers configured. Add your own provider to generate drafts.", { exact: true }),
        ).toBeVisible();
        await expect(
            page.getByText(
                "Deterministic execution works without a model. " +
                    "Disabling a provider or exhausting its budget never blocks Runs.",
                { exact: true },
            ),
        ).toBeVisible();
        await page.getByLabel("语言 / Language").selectOption("zh");
        await page.getByRole("button", { name: "工作台", exact: true }).click();
        await page.getByRole("button", { name: "停止在线领取 / Stop online worker", exact: true }).click();
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.online).toBe(false);
        await confirmDesktopOperation(page);
        const retainedCookies = await electron.evaluate(
            ({ session }, url) => session.fromPartition("persist:veriq-host").cookies.get({ url }),
            desktopApiOrigin,
        );
        expect(retainedCookies.some((cookie) => cookie.name === "veriq_session")).toBe(false);
        // The credential digest from the same real request pins the issuer fixture's probe target; before and
        // after logout, the fixture requests the platform with the original token.
        const accessDigest = await sentEmployee.evaluate((observer) => observer.digest());
        await sentEmployee.evaluate((observer) => observer.close());
        await sentEmployee.dispose();
        const probeSession = async () => {
            const response = await request.post("http://127.0.0.1:18892/__probe/session", {
                headers: {
                    "X-VeriQ-OAuth-Probe": oauthProbeKey,
                    "X-VeriQ-OAuth-Access-SHA256": accessDigest,
                },
            });
            expect(response.ok()).toBe(true);
            return response.json();
        };
        expect(await probeSession()).toEqual({
            status: 200,
            employee: "desktop-admin@example.com",
            platformRevoked: false,
            issuerRevoked: false,
        });
        await page.getByRole("button", { name: "退出登录", exact: true }).click();
        await expect.poll(probeSession).toEqual({
            status: 401,
            employee: null,
            platformRevoked: true,
            issuerRevoked: true,
        });
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).user).toBeUndefined();
        expect(
            requirePresent(requirePresent((await page.evaluate(() => window.veriq.state())).agent).device).workspaceId,
        ).toBe(workspaceId);
        console.log("Original native Bearer revoked by platform and issuer after GUI logout; device binding retained");
    } finally {
        await teardownDesktop(electron, profile, agentPid, server);
    }
});

/**
 * A delayed component-level bridge receipt verifies the bilingual cancel button, concurrent cancellation during
 * startup, and the exact reservation identity.
 *
 * The real background latch is covered by a separate case.
 */
test("component-only startup projection cancels its exact reservation", async () => {
    const assets = resolve("out/renderer");
    const browser = await chromium.launch({
        env: applicationEnvironment,
        chromiumSandbox: true,
        channel: "chromium-headless-shell",
        headless: true,
    });
    try {
        const page = await browser.newPage();
        await page.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== "https://desktop-component.invalid") return route.abort();
            const path = resolve(assets, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
            if (!path.startsWith(assets + "/")) return route.abort();
            await route.fulfill({
                body: await readFile(path),
                contentType: path.endsWith(".js")
                    ? "text/javascript"
                    : path.endsWith(".css")
                      ? "text/css"
                      : "text/html",
            });
        });
        await page.addInitScript(() => {
            localStorage.setItem("veriq.language", "zh");
            const calls: unknown[] = [];
            const firstId = "11111111-1111-4111-8111-111111111111";
            const nextId = "22222222-2222-4222-8222-222222222222";
            let finishCancellation: (() => void) | undefined;
            let rejectStart: ((failure: Error) => void) | undefined;
            const value = {
                origin: "https://platform.example",
                tray: false,
                version: "component-test",
                agent: {
                    node: "24.22.1",
                    pid: 1,
                    active: null,
                    online: false,
                    bundles: [],
                    history: [],
                    headedAvailable: false,
                    browser: { available: true, source: "Component fixture" },
                    preparing: {
                        id: firstId,
                        operation: "onlineStart",
                        cancelling: false,
                    } as { id: string; operation: string; cancelling: boolean } | undefined,
                },
            };
            Object.defineProperty(window, "componentCalls", { value: calls });
            Object.defineProperty(window, "componentStartup", {
                value: {
                    finishCancellation: () => {
                        if (!finishCancellation) throw new Error("STARTUP_FIXTURE_CANCEL_MISSING");
                        finishCancellation();
                        finishCancellation = undefined;
                    },
                    releaseReservation: () => {
                        value.agent.preparing = undefined;
                    },
                },
            });
            Object.defineProperty(window, "veriq", {
                value: {
                    state: async () => structuredClone(value),
                    local: async (command: { operation: string; startupId?: string }) => {
                        calls.push(command);
                        if (command.operation === "onlineStart") {
                            value.agent.preparing = { id: nextId, operation: "onlineStart", cancelling: false };
                            return new Promise((_, reject) => {
                                rejectStart = reject;
                            });
                        }
                        await new Promise<void>((resolve) => {
                            finishCancellation = resolve;
                        });
                        if (command.startupId === firstId && value.agent.preparing) {
                            value.agent.preparing.cancelling = true;
                        } else if (command.startupId === nextId) {
                            value.agent.preparing = undefined;
                            rejectStart?.(
                                new Error("Error invoking remote method 'veriq:desktop': Error: AGENT_START_CANCELLED"),
                            );
                        }
                        return { requested: true };
                    },
                },
            });
        });
        await page.goto("https://desktop-component.invalid/");
        await expect(page).toHaveTitle("VeriQ · 用可复现的验证，支撑软件质量。");
        await page.getByRole("button", { name: "本机工具", exact: true }).click();
        await expect(page.getByText("准备中 / Preparing", { exact: true })).toBeVisible();
        await page.getByLabel("语言 / Language").selectOption("en");
        await expect(page.getByRole("button", { name: "Cancel startup", exact: true })).toBeEnabled();
        await page.getByLabel("语言 / Language").selectOption("zh");
        await page.getByRole("button", { name: "取消启动", exact: true }).click();
        await expect(page.getByRole("button", { name: "取消启动", exact: true })).toBeDisabled();
        await page.evaluate(() => Reflect.get(window, "componentStartup").finishCancellation());
        await expect(page.getByRole("button", { name: "取消启动", exact: true })).toBeDisabled();
        expect(await page.evaluate(() => Reflect.get(window, "componentCalls"))).toEqual([
            { operation: "cancel", startupId: "11111111-1111-4111-8111-111111111111" },
        ]);

        await page.evaluate(() => Reflect.get(window, "componentStartup").releaseReservation());
        await expect(page.getByText("就绪 / Idle", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "启动在线领取 / Start online worker", exact: true }).click();
        await page.getByLabel("语言 / Language").selectOption("en");
        const cancelSecond = page.getByRole("button", { name: "Cancel startup", exact: true });
        await expect(cancelSecond).toBeEnabled();
        await cancelSecond.click();
        await expect(cancelSecond).toBeDisabled();
        await page.evaluate(() => Reflect.get(window, "componentStartup").finishCancellation());
        await expect(cancelSecond).toHaveCount(0);
        await expect(page.getByText("就绪 / Idle", { exact: true })).toBeVisible();
        await expect(page.getByRole("alert")).toHaveCount(0);
        expect(await page.evaluate(() => Reflect.get(window, "componentCalls"))).toEqual([
            { operation: "cancel", startupId: "11111111-1111-4111-8111-111111111111" },
            { operation: "onlineStart" },
            { operation: "cancel", startupId: "22222222-2222-4222-8222-222222222222" },
        ]);
    } finally {
        await browser.close();
    }
});

/**
 * Real Cookie acceptance establishes a persistent Session through the production main's protection latch.
 *
 * After writing a public synthetic value, it closes all owned processes and independently reads SQLite;
 * reopening the same profile must restore the same Cookie. Both an empty plaintext column and provider ciphertext
 * in the database must hold, and safeStorage availability cannot substitute for disk evidence.
 */
test("production Cookie session persists protected rows and restores after restart", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { stat, writeFile } = await import("node:fs/promises");
    const root = resolve("..");
    const profile = await desktopTestProfile("/tmp/veriq-cookie-gui-");
    const value = "VeriQ-public-synthetic-cookie-check-2026";
    let electron: Awaited<ReturnType<typeof _electron.launch>> | undefined;
    let agentPid: number | undefined;
    const launch = async () => {
        electron = await _electron.launch({
            chromiumSandbox: true,
            executablePath: requirePresent(process.env.VERIQ_TEST_ELECTRON),
            args: [resolve(".")],
            env: {
                ...applicationEnvironment,
                VERIQ_DESKTOP_PROFILE: profile,
                VERIQ_DESKTOP_NODE: process.execPath,
                VERIQ_DESKTOP_ENGINE: engine.directory,
                VERIQ_DESKTOP_ENGINE_VERSION: engine.version,
                VERIQ_DESKTOP_BROWSER: desktopBrowser(root),
            },
        });
        const page = await electron.firstWindow({ timeout: 10000 });
        await page.getByLabel("语言 / Language").selectOption("zh");
        await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).agent?.pid).toBeGreaterThan(0);
        agentPid = (await page.evaluate(() => window.veriq.state())).agent?.pid;
        return electron;
    };
    try {
        const first = await launch();
        const observation = await first.evaluate(async ({ session, safeStorage }, synthetic) => {
            const target = session.fromPartition("persist:veriq-host");
            await target.cookies.set({
                url: "https://cookie.veriq.invalid/",
                name: "veriq_cookie_protection_test",
                value: synthetic,
                secure: true,
                httpOnly: true,
                sameSite: "strict",
                expirationDate: Math.floor(Date.now() / 1000) + 3600,
            });
            await target.cookies.flushStore();
            const encrypted = await safeStorage.encryptStringAsync("VeriQ public provider probe");
            const decrypted = await safeStorage.decryptStringAsync(encrypted);
            return {
                path: target.storagePath,
                provider: encrypted.subarray(0, 3).toString("ascii"),
                roundtrip: decrypted.result === "VeriQ public provider probe" && !decrypted.shouldReEncrypt,
                backend: safeStorage.getSelectedStorageBackend(),
            };
        }, value);
        expect(observation.path).toBe(resolve(profile, "electron/Partitions/veriq-host"));
        expect(observation.roundtrip).toBe(true);
        expect(["v11", "v12"]).toContain(observation.provider);
        expect(observation.backend).not.toBe("basic_text");
        await teardownDesktop(electron, profile, agentPid);
        electron = undefined;
        agentPid = undefined;
        const databasePath = resolve(requirePresent(observation.path), "Cookies");
        expect((await stat(databasePath)).size).toBeLessThan(64 * 1024 * 1024);
        const database = new DatabaseSync(databasePath, { readOnly: true, timeout: 3000 });
        let provider: string;
        try {
            const rows = database
                .prepare("SELECT value, encrypted_value FROM cookies WHERE host_key=? AND name=?")
                .all("cookie.veriq.invalid", "veriq_cookie_protection_test");
            expect(rows).toHaveLength(1);
            expect(requirePresent(rows[0]).value).toBe("");
            const encrypted = Buffer.from(requirePresent(rows[0]).encrypted_value as Uint8Array);
            provider = encrypted.subarray(0, 3).toString("ascii");
            expect(provider).toBe(observation.provider);
            expect(encrypted.length).toBeGreaterThan(32);
            expect(encrypted.includes(Buffer.from(value))).toBe(false);
        } finally {
            database.close();
        }
        expect((await readFile(databasePath)).includes(Buffer.from(value))).toBe(false);
        const reopened = await launch();
        const restored = await reopened.evaluate(async ({ session }) =>
            session.fromPartition("persist:veriq-host").cookies.get({
                url: "https://cookie.veriq.invalid/",
                name: "veriq_cookie_protection_test",
            }),
        );
        expect(restored).toHaveLength(1);
        expect(requirePresent(restored[0]).value).toBe(value);
        await writeFile(
            resolve(requirePresent(process.env.VERIQ_DESKTOP_EVIDENCE), "cookie-database.json"),
            JSON.stringify(
                {
                    provider,
                    backend: observation.backend,
                    probeRoundtrip: true,
                    cookieRows: 1,
                    plaintextColumnEmpty: true,
                    plaintextAbsentFromDatabase: true,
                    restoredAfterRestart: true,
                    source: "production persist:veriq-host session",
                },
                null,
                4,
            ) + "\n",
        );
    } finally {
        await teardownDesktop(electron, profile, agentPid);
    }
    await rm(profile, { recursive: true, force: true });
});
