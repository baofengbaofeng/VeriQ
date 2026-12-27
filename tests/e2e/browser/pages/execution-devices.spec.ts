import { consoleFixture, pageData, user, workspace } from "../support/mock-console";
import { createWorkspace, currentSession } from "../support/control-session";
import { chooseWorkspace } from "../support/console-controls";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { randomUUID } from "node:crypto";
import { test } from "../support/editor-fixture";
import { expect, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The test report extracts only error codes conforming to the CLI's fixed format, avoiding writing raw process
// output that may contain verification codes or registration credentials into the report.
function runtimeFailureCode(stderr: string) {
    return /^VeriQ: ([A-Z][A-Z0-9_]{2,99})\. Check doctor, connectivity and current authorization, then retry\.$/m.exec(
        stderr,
    )?.[1];
}

function runtimeExit(status: number | string | null, stderr: string) {
    const code = runtimeFailureCode(stderr);
    return code ? `Runtime exited with ${status}: ${code}` : `Runtime exited with ${status}`;
}

function cliEnv(directory: string, origin: string) {
    return { ...process.env, VERIQ_SERVER: origin, VERIQ_TOKEN_FILE: join(directory, "device-token") };
}

/**
 * Select the test space through real workspace search, then verify device operations from that space.
 */
async function selectRuntimeWorkspace(page: Page, workspaceId: string) {
    await page.goto("/runtimes");
    await expect(page.getByRole("heading", { name: "Runtimes", exact: true })).toBeAttached();
    await chooseWorkspace(page, workspaceId);
}

/**
 * Issue a token through the real deployment account API, confirming creation and disabling require closing the
 * result dialog, and the token still shows only in the original one-time window.
 */
test("Runtime account operations retain the one-time enrollment token dialog", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `runtime-dialogs-${randomUUID()}`);
    await selectRuntimeWorkspace(page, workspaceId);
    await page.getByRole("tab", { name: "Deployment service accounts", exact: true }).click();
    await page.getByRole("button", { name: "Create service account", exact: true }).click();
    const createAccount = page.getByRole("dialog", { name: "Create service account", exact: true });
    await createAccount.getByRole("textbox", { name: "Name", exact: true }).fill("Deployment dialog fixture");
    await createAccount.getByRole("button", { name: "Create service account", exact: true }).click();
    await acknowledgeOperation(page, "Service account created");
    const account = page.getByRole("row").filter({ hasText: "Deployment dialog fixture" });
    await account.getByRole("button", { name: "Issue enrollment token" }).click();
    await acknowledgeOperation(page, "Enrollment token issued");
    const issued = page.getByRole("dialog", { name: "Enrollment token issued", exact: true });
    expect((await issued.getByLabel("One-time enrollment token").inputValue()).length).toBeGreaterThan(40);
    await issued.getByRole("button", { name: "Close", exact: true }).click();
    await expect(issued).toHaveCount(0);
    await account.getByRole("button", { name: "Disable service account" }).click();
    await page
        .getByRole("dialog", { name: "Disable service account" })
        .getByRole("button", { name: "Disable service account" })
        .click();
    await acknowledgeOperation(page, "Service account disabled");
    await expect(account).toContainText("Disabled");
});

test("device approvals reject malformed input and replay without issuing a second device", async ({ page }) => {
    const { workspaceId, headers } = await editorScope(page, "negative-device-" + randomUUID());
    const base = "/api/v1/runtime/enrollments";
    const directory = "/api/v1/workspaces/" + workspaceId + "/devices";
    const count = async () => (await (await page.request.get(directory)).json()).total;
    const draft = {
        name: "Approval checks",
        capabilities: { engineVersion: "0.1.0", os: process.platform, arch: process.arch, browsers: ["chromium"] },
    };
    const post = async (path: string, data: Record<string, unknown>, status: number) => {
        const result = await page.request.post(base + path, { headers, data });
        expect(result.status()).toBe(status);
        const json = await result.json();
        if (status !== 200 || path !== "/poll") expect(Object.hasOwn(json, "deviceToken")).toBe(false);
        return json;
    };
    expect(await count()).toBe(0);
    await post("", { ...draft, name: " " }, 422);
    await post("", { ...draft, workspaceId }, 422);
    const { id, userCode, deviceCode } = await post("", draft, 201);
    const action = "/" + id + "/approve";
    const form = { userCode, workspaceId, private: true, sharedWithUserIds: [] };
    await post(action, { ...form, userCode: userCode.toLowerCase() + "!" }, 422);
    await post(action, { ...form, sharedWithUserIds: [randomUUID()] }, 422);
    await post(action, { ...form, role: "OWNER" }, 422);
    await post("/poll", { deviceCode, userCode }, 422);
    await post("/poll", { deviceCode }, 202);
    expect(await count()).toBe(0);
    const { runtimeId } = await post(action, form, 200);
    await post(action, form, 404);
    const issued = await post("/poll", { deviceCode }, 200);
    expect(issued.runnerId).toBe(runtimeId);
    expect(typeof issued.deviceToken).toBe("string");
    await post("/poll", { deviceCode }, 401);
    expect(await count()).toBe(1);
});

test("real CLI enrollment, owner consent, trust and revocation in Runtime UI", async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    if (!baseURL) throw new Error("Runtime browser tests require a base URL");
    const origin = new URL(baseURL).origin;
    await installed(page);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    const session = await currentSession(page.request);
    const { workspaceId: ws } = await createWorkspace(page.request, session.headers, {
        key: `runtime-browser-${randomUUID()}`,
        name: "Runtime Browser",
    });
    await selectRuntimeWorkspace(page, ws);
    const devices = page.getByRole("table", { name: "Registered devices", exact: true });
    await expect(devices.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    const directory = await mkdtemp(join(await realpath(tmpdir()), "veriq-browser-device-"));
    const child = spawn(process.env.VERIQ_TEST_CLI ?? "veriq", ["login", "--name", "Browser laptop"], {
        env: cliEnv(directory, origin),
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const issuedCode = Promise.withResolvers<string>();
    // Output the approval code only after the CLI receives the
    // registration receipt, waiting on standard output or the exit event and reusing the case's overall deadline.
    child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        const code = /^Approval code: ([A-Z2-7]{12})\r?\n/m.exec(stdout)?.[1];
        if (code) issuedCode.resolve(code);
    });
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.once("error", () => issuedCode.reject(new Error("Runtime CLI could not start")));
    const exit = new Promise<number | null>((resolve) => {
        child.once("close", (status, signal) => {
            issuedCode.reject(new Error(`${runtimeExit(status ?? signal, stderr)} before issuing an approval code`));
            resolve(status);
        });
    });
    const stopChild = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    };
    page.once("close", stopChild);
    try {
        const code = await issuedCode.promise;
        await page.getByRole("button", { name: "New device approval", exact: true }).click();
        const approval = page.getByRole("dialog", { name: "Approve a device", exact: true });
        await approval.getByLabel("Approval code").fill(code);
        await approval.getByRole("button", { name: "Inspect device", exact: true }).click();
        await expect(approval.getByRole("heading", { name: "Browser laptop", exact: true })).toBeVisible();
        await approval.getByRole("button", { name: "Approve device", exact: true }).click();
        await acknowledgeOperation(page, "Device approved");
        await expect(approval).toHaveCount(0);
        await expect(page.getByRole("tab", { name: "Registered devices", exact: true })).toHaveAttribute(
            "aria-selected",
            "true",
        );
        expect(await exit).toBe(0);
        const config = { deviceToken: (await readFile(join(directory, "device-token"), "utf8")).trim() };
        expect(
            typeof config.deviceToken === "string" &&
                !stdout.includes(config.deviceToken) &&
                !stderr.includes(config.deviceToken),
            "Runtime output must not contain device credentials",
        ).toBe(true);
        await selectRuntimeWorkspace(page, ws);
        const row = page
            .getByRole("row")
            .filter({ has: page.getByRole("cell", { name: "Browser laptop", exact: true }) });
        await expect(row).toContainText("Offline");
        await expect(row).toContainText("User registered");
        await row.getByRole("button", { name: "Device sharing", exact: true }).click();
        const settings = page.getByRole("dialog", {
            name: /^(Device sharing|Device trust|Workspace credential delivery)$/,
        });
        await settings.getByLabel("Share with the Workspace").check();
        await settings.getByRole("button", { name: "Save sharing" }).click();
        await acknowledgeOperation(page, "Sharing updated");
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await row.getByRole("button", { name: "Device trust", exact: true }).click();
        await settings.getByLabel("Managed", { exact: true }).check();
        await settings.getByRole("button", { name: "Save trust" }).click();
        await acknowledgeOperation(page, "Current trust updated");
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await expect(settings).toHaveCount(0);
        await expect(row.getByRole("cell", { name: "Managed", exact: true })).toBeVisible();
        await row.getByRole("button", { name: "Workspace credential delivery", exact: true }).click();
        await settings.getByLabel("Allow platform credential delivery").check();
        await settings.getByRole("button", { name: "Save credential delivery" }).click();
        await acknowledgeOperation(page, "Workspace credential delivery updated");
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await expect(settings).toHaveCount(0);
        await page.screenshot({
            path: test.info().outputPath("runtime-managed.png"),
            fullPage: true,
        });
        for (const [title, save] of [
            ["Device sharing", "Save sharing"],
            ["Device trust", "Save trust"],
            ["Workspace credential delivery", "Save credential delivery"],
        ] as const) {
            await row.getByRole("button", { name: title, exact: true }).click();
            await expect(settings.getByRole("button", { name: save })).toBeDisabled();
            await settings.getByRole("button", { name: "Close", exact: true }).press("Enter");
        }
        await row.getByRole("button", { name: "Revoke device" }).click();
        await page
            .getByRole("dialog", { name: "Revoke device" })
            .getByRole("button", { name: "Revoke device" })
            .click();
        await acknowledgeOperation(page, "Runtime revoked");
        await expect(settings).toHaveCount(0);
        await expect(row.getByRole("cell", { name: "Revoked", exact: true }).first()).toBeVisible();
        const rejected = await page.request.get("/api/v1/runtime/self", {
            headers: { Authorization: "Bearer " + config.deviceToken },
        });
        expect(rejected.status()).toBe(401);
    } finally {
        page.off("close", stopChild);
        stopChild();
        await exit;
        await rm(directory, { recursive: true, force: true });
    }
});

test("deployment account UI registers a real service Runtime through CLI stdin and logs out", async ({
    page,
    baseURL,
}) => {
    test.setTimeout(60_000);
    if (!baseURL) throw new Error("Runtime browser tests require a base URL");
    const origin = new URL(baseURL).origin;
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    const session = await currentSession(page.request);
    const { workspaceId: ws } = await createWorkspace(page.request, session.headers, {
        key: `runtime-cloud-browser-${randomUUID()}`,
        name: "Cloud Browser",
    });
    await selectRuntimeWorkspace(page, ws);
    await page.getByRole("tab", { name: "Deployment service accounts", exact: true }).click();
    await page.getByRole("button", { name: "Create service account", exact: true }).click();
    const createAccount = page.getByRole("dialog", { name: "Create service account", exact: true });
    await createAccount.getByRole("textbox", { name: "Name", exact: true }).fill("Browser deployment");
    await createAccount.getByRole("button", { name: "Create service account", exact: true }).click();
    await acknowledgeOperation(page, "Service account created");
    const account = page.getByRole("row").filter({
        has: page.getByRole("cell", { name: "Browser deployment", exact: true }),
    });
    await account.getByRole("button", { name: "Issue enrollment token" }).click();
    await acknowledgeOperation(page, "Enrollment token issued");
    const token = await page.getByLabel("One-time enrollment token").inputValue();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("One-time enrollment token")).toHaveCount(0);
    const directory = await mkdtemp(join(await realpath(tmpdir()), "veriq-cloud-device-"));
    const run = (args: string[], input = "") =>
        new Promise<{ status: number | null; output: string; stderr: string }>((resolve) => {
            const child = spawn(process.env.VERIQ_TEST_CLI ?? "veriq", args, { env: cliEnv(directory, origin) });
            let output = "";
            let stderr = "";
            child.stdout.on("data", (d) => (output += String(d)));
            child.stderr.on("data", (d) => {
                output += String(d);
                stderr += String(d);
            });
            child.on("close", (status) => resolve({ status, output, stderr }));
            child.stdin.end(input);
        });
    try {
        const enrolled = await run(["enroll", "--name", "Cloud browser worker", "--share-with-workspace"], token);
        expect(enrolled.status, runtimeExit(enrolled.status, enrolled.stderr)).toBe(0);
        expect(
            typeof token === "string" && !enrolled.output.includes(token),
            "Runtime CLI output must not contain the enrollment token",
        ).toBe(true);
        const config = { deviceToken: (await readFile(join(directory, "device-token"), "utf8")).trim() };
        const status = await run(["status"]);
        expect(status.status).toBe(0);
        expect(status.output.includes("OFFLINE"), "Runtime status must report OFFLINE").toBe(true);
        expect(status.output.includes("USER_REGISTERED"), "Runtime status must report USER_REGISTERED").toBe(true);
        expect(
            typeof config.deviceToken === "string" && !status.output.includes(config.deviceToken),
            "Runtime status output must not contain device credentials",
        ).toBe(true);
        expect(
            (await run(["workspace", "list"])).output.includes(ws),
            "Runtime workspace list must include the enrolled Workspace",
        ).toBe(true);
        expect((await run(["workspace", "use", ws])).status).toBe(0);
        expect((await run(["workspace", "use", "00000000-0000-4000-8000-000000000000"])).status).toBe(1);
        await page.getByRole("tab", { name: "Registered devices", exact: true }).click();
        await selectRuntimeWorkspace(page, ws);
        await expect(
            page
                .getByRole("row")
                .filter({ has: page.getByRole("cell", { name: "Cloud browser worker", exact: true }) }),
        ).toContainText("Service account device");
        expect((await run(["logout"])).status).toBe(0);
        expect(
            (
                await page.request.get("/api/v1/runtime/self", {
                    headers: { Authorization: "Bearer " + config.deviceToken },
                })
            ).status(),
        ).toBe(401);
        await page.getByRole("tab", { name: "Deployment service accounts", exact: true }).click();
        await account.getByRole("button", { name: "Disable service account" }).click();
        await page
            .getByRole("dialog", { name: "Disable service account" })
            .getByRole("button", { name: "Disable service account" })
            .click();
        await acknowledgeOperation(page, "Service account disabled");
        await expect(account).toContainText("Disabled");
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("browser mode uses the current revision and requires an available display to switch back", async ({ page }) => {
    await consoleFixture(page);
    const runtimeId = randomUUID();
    const base = "/api/v1/workspaces/" + workspace.id + "/devices";
    const device = {
        runtimeId,
        name: "Browser node",
        ownerId: user.id,
        ownerType: "USER",
        online: true,
        engineId: "1.0.0",
        canManage: true,
        capabilities: { os: "linux", arch: "x64", browsers: ["chromium"] },
    };
    let mode = { health: "READY", headless: false, headedAvailable: true, revision: 7 };
    const writes: unknown[] = [];
    await page.route("**" + base + "?*", (route) => route.fulfill({ json: pageData([device]) }));
    await page.route("**" + base + "/" + runtimeId + "/quota", (route) =>
        route.fulfill({ json: { revision: 1, quota: 2 } }),
    );
    await page.route("**" + base + "/" + runtimeId + "/browser", (route) => {
        if (route.request().method() === "PUT") {
            writes.push(route.request().postDataJSON());
            mode = { ...mode, revision: 8, headless: true, health: "SWITCHING" };
        }
        return route.fulfill({ json: mode });
    });
    await page.goto("/runtimes?workspaceId=" + workspace.id);
    await page.getByRole("button", { name: "View device details" }).click();
    const drawer = page.getByRole("dialog", { name: device.name, exact: true });
    const group = drawer.getByRole("radiogroup", { name: "Browser mode:", exact: true });
    const quota = drawer.getByRole("spinbutton", { name: "Concurrency quota:", exact: true });
    const headless = group.getByRole("radio", { name: "Headless" });
    const windowed = group.getByRole("radio", { name: "Windowed" });
    await expect(windowed).toBeChecked();
    await expect(headless).not.toBeChecked();
    await headless.click();
    const feedback = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(feedback).toContainText("Browser mode saved");
    await feedback.getByRole("button", { name: "OK" }).click();
    await expect(headless).toBeChecked();
    await expect(headless).toBeDisabled();
    await expect(windowed).toBeDisabled();
    await expect(group).toBeFocused();
    const message = "Waiting for the device to switch to headless mode";
    const progress = group.getByRole("status", { name: message });
    await expect(progress).toBeVisible();
    await expect(group).not.toContainText(message);
    await expect(drawer.locator(".vq-runtime-browser-mode")).toHaveCSS("border-top-width", "1px");
    await expect(drawer.locator(".vq-runtime-form")).toHaveCSS("border-top-width", "0px");
    const offsets = await drawer.locator(".vq-detail-table tbody tr").evaluateAll((rows) => {
        function textCenter(cell: Element) {
            const range = document.createRange();
            range.selectNodeContents(cell);
            const { top, bottom } = range.getBoundingClientRect();
            return (top + bottom) / 2;
        }
        return rows.flatMap((row) => {
            const label = row.querySelector("th");
            const value = row.querySelector("td");
            return label && value?.textContent ? [Math.abs(textCenter(label) - textCenter(value))] : [];
        });
    });
    expect(offsets.length).toBeGreaterThan(0);
    expect(Math.max(...offsets)).toBeLessThanOrEqual(1);
    const radioTop = await headless.evaluate((radio) => radio.getBoundingClientRect().top);
    expect(await progress.evaluate((icon) => icon.getBoundingClientRect().top)).toBeCloseTo(radioTop, 0);
    await progress.focus();
    await expect(page.getByRole("tooltip", { name: message })).toBeVisible();
    await expect(group).not.toContainText("SWITCHING");
    const valueStart = await drawer
        .getByText(runtimeId, { exact: true })
        .evaluate((id) => id.getBoundingClientRect().x);
    for (const control of [headless, quota]) {
        expect(await control.evaluate((element) => element.getBoundingClientRect().x)).toBeCloseTo(valueStart, 0);
    }
    mode = { ...mode, health: "READY", headedAvailable: false };
    await expect(headless).toBeEnabled({ timeout: 10000 });
    await expect(windowed).toBeDisabled();
    await expect(group.getByRole("status")).toHaveCount(0);
    expect(writes).toEqual([{ revision: 7, headless: true }]);
});
