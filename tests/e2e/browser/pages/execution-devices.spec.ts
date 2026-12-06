import { chooseWorkspace } from "../support/console-controls";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { execFile, spawn } from "node:child_process";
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

async function attachDoctorChecks(directory: string, origin: string) {
    const summary = await new Promise<string>((resolve) => {
        execFile(
            process.execPath,
            [
                "--import",
                "tsx",
                "src/cli.ts",
                "--config-dir",
                directory,
                "doctor",
                "--server",
                origin,
                ...(process.env.VERIQ_TEST_CHROMIUM ? ["--browser-executable", process.env.VERIQ_TEST_CHROMIUM] : []),
            ],
            { cwd: "../runtime", timeout: 15_000, maxBuffer: 16_384 },
            (_error, stdout) => {
                const names = [
                    "Node",
                    "OS / architecture",
                    "@veriq/compiler",
                    "@veriq/runner-sdk",
                    "browser executable",
                    "browser launch",
                    "control network",
                ];
                const lines = stdout.split("\n");
                const checks = names.flatMap((name) => {
                    const line = lines.find(
                        (entry) => entry.startsWith(`PASS ${name}: `) || entry.startsWith(`FAIL ${name}: `),
                    );
                    return line ? [`${name} ${line.startsWith("PASS ") ? "PASS" : "FAIL"}`] : [];
                });
                resolve(checks.length ? checks.join("\n") : "Runtime doctor diagnostic unavailable");
            },
        );
    });
    await test.info().attach("Runtime doctor checks", { body: summary, contentType: "text/plain" });
}

/**
 * Select the test space through real workspace search, then verify device operations from that space.
 */
async function selectRuntimeWorkspace(page: Page, workspaceId: string) {
    await page.goto("/runtimes");
    await expect(page.getByRole("heading", { name: "Runtimes", exact: true })).toBeVisible();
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
    await issued.getByRole("button", { name: "Dismiss token" }).click();
    await expect(issued).toHaveCount(0);
    await account.getByRole("button", { name: "Disable service account" }).click();
    await page
        .getByRole("dialog", { name: "Disable service account" })
        .getByRole("button", { name: "Disable service account" })
        .click();
    await acknowledgeOperation(page, "Service account disabled");
    await expect(account).toContainText("Disabled");
});

test("real CLI enrollment, owner consent, trust and revocation in Runtime UI", async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    if (!baseURL) throw new Error("Runtime browser tests require a base URL");
    const origin = new URL(baseURL).origin;
    const state = (await (await page.request.get("/api/v1/setup")).json()).data;
    const headers = { Origin: origin, "X-CSRF-Token": state.csrfToken };
    if (!state.initialized)
        expect(
            (
                await page.request.post("/api/v1/setup", {
                    headers,
                    data: {
                        installationSecret: "browser-operator-secret",
                        email: "browser-admin@example.com",
                        displayName: "Browser Administrator",
                        password: "Browser password 123!",
                    },
                })
            ).status(),
        ).toBe(201);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    const session = (await (await page.request.get("/api/v1/auth/session")).json()).data;
    headers["X-CSRF-Token"] = session.csrfToken;
    const ws = (
        await (
            await page.request.post("/api/v1/workspaces", {
                headers,
                data: { key: `runtime-browser-${randomUUID()}`, name: "Runtime Browser" },
            })
        ).json()
    ).data.id;
    await selectRuntimeWorkspace(page, ws);
    await expect(page.getByText("No registered Runtimes in this Workspace")).toBeVisible();
    const directory = await mkdtemp(join(await realpath(tmpdir()), "veriq-browser-device-"));
    const child = spawn(
        process.execPath,
        [
            "--import",
            "tsx",
            "src/cli.ts",
            "--config-dir",
            directory,
            "login",
            "--server",
            origin,
            "--name",
            "Browser laptop",
            ...(process.env.VERIQ_TEST_CHROMIUM ? ["--browser-executable", process.env.VERIQ_TEST_CHROMIUM] : []),
        ],
        { cwd: "../runtime", stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const issuedCode = Promise.withResolvers<string>();
    // Output the approval code only after the process completes a real self-check and receives the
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
    let codeReceived = false;
    try {
        const code = await issuedCode.promise;
        codeReceived = true;
        await page.getByRole("tab", { name: "Approve device", exact: true }).click();
        await page.getByRole("button", { name: "Approve device", exact: true }).click();
        const approval = page.getByRole("dialog", { name: "Approve a device", exact: true });
        await approval.getByLabel("Approval code").fill(code);
        await approval.getByRole("button", { name: "Inspect device", exact: true }).click();
        await expect(approval.getByRole("button", { name: "Approve device", exact: true }).locator("..")).toContainText(
            "Browser laptop",
        );
        await approval.getByRole("button", { name: "Approve device", exact: true }).click();
        await acknowledgeOperation(page, "Device approved");
        await expect(approval).toHaveCount(0);
        await page.getByRole("tab", { name: "Registered devices", exact: true }).click();
        expect(await exit).toBe(0);
        const config = JSON.parse(await readFile(join(directory, "device.json"), "utf8"));
        expect(
            typeof config.deviceToken === "string" &&
                !stdout.includes(config.deviceToken) &&
                !stderr.includes(config.deviceToken),
            "Runtime output must not contain device credentials",
        ).toBe(true);
        const row = page
            .getByRole("row")
            .filter({ has: page.getByRole("cell", { name: "Browser laptop", exact: true }) });
        await expect(card).toContainText("Offline");
        await expect(card).toContainText("User registered");
        await row.getByRole("button", { name: "Manage device", exact: true }).click();
        const settings = page.getByRole("dialog", { name: "Browser laptop", exact: true });
        await settings.getByLabel("Share with the Workspace").check();
        await settings.getByRole("button", { name: "Save sharing" }).click();
        await acknowledgeOperation(page, "Sharing updated");
        await settings.getByRole("combobox", { name: "Current trust", exact: true }).click();
        await page.getByRole("option", { name: "Managed", exact: true }).click();
        await settings.getByRole("button", { name: "Save trust" }).click();
        await acknowledgeOperation(page, "Current trust updated");
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await expect(settings).toHaveCount(0);
        await expect(row.getByRole("cell", { name: "Managed", exact: true })).toBeVisible();
        await row.getByRole("button", { name: "Manage device", exact: true }).click();
        await settings.getByLabel("Allow platform credential delivery").check();
        await settings.getByRole("button", { name: "Save credential delivery" }).click();
        await acknowledgeOperation(page, "Workspace credential delivery updated");
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await expect(settings).toHaveCount(0);
        await page.screenshot({
            path: "../.superpowers/sdd/veriq-1/evidence/t08/runtime-managed.png",
            fullPage: true,
        });
        await row.getByRole("button", { name: "Manage device", exact: true }).click();
        await settings.getByRole("button", { name: "Revoke device" }).click();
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
    } catch (error) {
        if (!codeReceived && runtimeFailureCode(stderr) === "DOCTOR_FAILED") {
            await attachDoctorChecks(directory, origin);
            const status = child.exitCode ?? child.signalCode;
            if (status !== null) {
                await test.info().attach("Runtime enrollment exit", {
                    body: runtimeExit(status, stderr),
                    contentType: "text/plain",
                });
            }
        }
        throw error;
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
    const session = (await (await page.request.get("/api/v1/auth/session")).json()).data;
    const ws = (
        await (
            await page.request.post("/api/v1/workspaces", {
                headers: { Origin: origin, "X-CSRF-Token": session.csrfToken },
                data: { key: `runtime-cloud-browser-${randomUUID()}`, name: "Cloud Browser" },
            })
        ).json()
    ).data.id;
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
    await page.getByRole("button", { name: "Dismiss token" }).click();
    const directory = await mkdtemp(join(await realpath(tmpdir()), "veriq-cloud-device-"));
    const run = (args: string[], input = "") =>
        new Promise<{ status: number | null; output: string; stderr: string }>((resolve) => {
            const child = spawn(
                process.execPath,
                ["--import", "tsx", "src/cli.ts", "--config-dir", directory, ...args],
                { cwd: "../runtime" },
            );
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
        const enrolled = await run(
            [
                "enroll-service",
                "--server",
                origin,
                "--name",
                "Cloud browser worker",
                "--share-workspace",
                ...(process.env.VERIQ_TEST_CHROMIUM ? ["--browser-executable", process.env.VERIQ_TEST_CHROMIUM] : []),
            ],
            token,
        );
        if (enrolled.status !== 0 && runtimeFailureCode(enrolled.stderr) === "DOCTOR_FAILED") {
            await attachDoctorChecks(directory, origin);
        }
        expect(enrolled.status, runtimeExit(enrolled.status, enrolled.stderr)).toBe(0);
        expect(
            typeof token === "string" && !enrolled.output.includes(token),
            "Runtime CLI output must not contain the enrollment token",
        ).toBe(true);
        const config = JSON.parse(await readFile(join(directory, "device.json"), "utf8"));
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
        await page.getByRole("button", { name: "Refresh devices" }).click();
        await expect(
            page
                .getByRole("row")
                .filter({ has: page.getByRole("cell", { name: "Cloud browser worker", exact: true }) }),
        ).toContainText("Managed cloud");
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
