import { openWorkspaceMenu, workspaceOption, workspacePicker } from "./support/console-controls";
import { acknowledgeOperation, editorScope } from "./editor-fixture";
import { installed } from "./support/install-console";
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 测试报告只提取符合 CLI 固定格式的错误码，避免把可能含验证码或注册凭据的原始进程输出写入报告。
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
 * 从真实分页响应读取页码并通过页面按钮加载已知空间，重复项或耗尽列表时均在启动命令行前明确失败。
 */
async function selectRuntimeWorkspace(page: Page, workspaceId: string) {
    const firstPage = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
            response.request().method() === "GET" &&
            url.pathname === "/api/v1/workspaces" &&
            url.searchParams.get("page") === "1"
        );
    });
    await page.goto("/runtimes");
    await expect(page.getByRole("heading", { name: "Runtimes", exact: true })).toBeVisible();
    const picker = workspacePicker(page);
    await openWorkspaceMenu(page);
    const target = workspaceOption(page, workspaceId);
    const seenIds = new Set<string>();

    let response = await firstPage;
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
        expect(response.status()).toBe(200);
        const body: PlatformComponents["schemas"]["WorkspaceDTOPageEnvelope"] = await response.json();
        const { items, page: currentPage, totalPages } = body.data;
        const last = items.at(-1);
        if (!last) throw new Error("Workspace pages must contain new options");
        for (const item of items) {
            expect(seenIds.has(item.id), "Workspace pages must not repeat IDs").toBe(false);
            seenIds.add(item.id);
        }
        await expect(workspaceOption(page, last.id)).toBeVisible();
        if ((await target.count()) === 1) {
            await target.click();
            await expect(picker).toHaveAttribute("data-workspace-id", workspaceId);
            return;
        }
        if (currentPage >= totalPages) throw new Error("Known Runtime Workspace was absent from the complete list");
        if (pageNumber === 99) break;
        const more = page
            .getByRole("navigation", { name: "Select Workspace" })
            .getByRole("button", { name: "Next", exact: true });
        await expect(more).toBeEnabled();
        const nextPage = page.waitForResponse((candidate) => {
            const url = new URL(candidate.url());
            return (
                candidate.request().method() === "GET" &&
                url.pathname === "/api/v1/workspaces" &&
                url.searchParams.get("page") === String(currentPage + 1)
            );
        });
        await more.click();
        response = await nextPage;
    }
    throw new Error("Known Runtime Workspace was not loaded within 100 pages");
}

/**
 * 通过真实部署账号接口签发令牌，确认创建与禁用需要关闭结果弹窗，令牌仍仅在原有的一次性窗口内显示。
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
    await acknowledgeOperation(page, "Service account created.");
    const account = page.getByRole("article").filter({ hasText: "Deployment dialog fixture" });
    await account.getByRole("button", { name: "Issue enrollment token" }).click();
    await acknowledgeOperation(page, "Enrollment token issued");
    const issued = page.getByRole("dialog", { name: "Enrollment token issued", exact: true });
    expect((await issued.getByLabel("One-time enrollment token").inputValue()).length).toBeGreaterThan(40);
    await issued.getByRole("button", { name: "Dismiss token" }).click();
    await expect(issued).toHaveCount(0);
    await account.getByRole("button", { name: "Disable service account" }).click();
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
    await expect(page.getByText("No registered Runtimes in this Workspace.")).toBeVisible();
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
    let output = "";
    let stderr = "";
    child.stdout.on("data", (d) => (output += String(d)));
    child.stderr.on("data", (d) => {
        output += String(d);
        stderr += String(d);
    });
    const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
    const approvalCode = () => /Approval code: ([A-Z2-7]{12})/.exec(output)?.[1];
    try {
        await expect
            .poll(() => {
                if (approvalCode()) return "Approval issued";
                const status = child.exitCode ?? child.signalCode;
                return status === null ? "Awaiting approval code" : runtimeExit(status, stderr);
            })
            .toBe("Approval issued");
        const code = approvalCode();
        if (!code) throw new Error("The approved Runtime code was unavailable");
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
            typeof config.deviceToken === "string" && !output.includes(config.deviceToken),
            "Runtime output must not contain device credentials",
        ).toBe(true);
        const card = page
            .getByRole("article")
            .filter({ has: page.getByRole("heading", { name: "Browser laptop", exact: true }) });
        await expect(card).toContainText("OFFLINE");
        await expect(card).toContainText("User registered");
        await card.getByRole("button", { name: "Manage device", exact: true }).click();
        const settings = page.getByRole("dialog", { name: "Browser laptop", exact: true });
        await settings.getByLabel("Share with the Workspace").check();
        await settings.getByRole("button", { name: "Save sharing" }).click();
        await acknowledgeOperation(page, "Sharing updated");
        await settings.getByRole("combobox", { name: "Current trust", exact: true }).click();
        await page.getByRole("option", { name: "Managed", exact: true }).click();
        await settings.getByRole("button", { name: "Save trust" }).click();
        await acknowledgeOperation(page, "Current trust updated.");
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await expect(settings).toHaveCount(0);
        await expect(card.getByText("Current trust:")).toContainText("Managed");
        await card.getByRole("button", { name: "Manage device", exact: true }).click();
        await settings.getByLabel("Allow platform credential delivery").check();
        await settings.getByRole("button", { name: "Save credential delivery" }).click();
        await acknowledgeOperation(page, "Workspace credential delivery updated");
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await expect(settings).toHaveCount(0);
        await page.screenshot({
            path: "../../.superpowers/sdd/veriq-1/evidence/t08/runtime-managed.png",
            fullPage: true,
        });
        await card.getByRole("button", { name: "Manage device", exact: true }).click();
        await settings.getByRole("button", { name: "Revoke device" }).click();
        await acknowledgeOperation(page, "Runtime revoked");
        await expect(settings).toHaveCount(0);
        await expect(card.getByText("Current trust:")).toContainText("Revoked");
        const rejected = await page.request.get("/api/v1/runtime/self", {
            headers: { Authorization: "Bearer " + config.deviceToken },
        });
        expect(rejected.status()).toBe(401);
    } catch (error) {
        if (!approvalCode() && (child.exitCode === null || runtimeFailureCode(stderr) === "DOCTOR_FAILED")) {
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
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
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
    await acknowledgeOperation(page, "Service account created.");
    const account = page.getByRole("article").filter({
        has: page.getByRole("heading", {
            name: "Browser deployment",
            exact: true,
        }),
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
                .getByRole("article")
                .filter({ has: page.getByRole("heading", { name: "Cloud browser worker", exact: true }) }),
        ).toContainText("MANAGED_CLOUD");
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
        await acknowledgeOperation(page, "Service account disabled");
        await expect(account).toContainText("Disabled");
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
