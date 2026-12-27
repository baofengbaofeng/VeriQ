import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import {
    dialogsFor,
    inspectDialogs,
    inspectMenus,
    inspectSchemas,
    inspectStep,
    menuStates,
    schemaStates,
    staticDatasetLink,
    stepStates,
} from "./drill-down.ts";
import { inspect, tableLabels } from "./inspect.ts";

const inventory = readFileSync(new URL("../../WEB-PAGES.md", import.meta.url), "utf8");
// Extract every URL in the first column, including grouped status pages.
export const routes = inventory
    .split("\n")
    .flatMap((line) =>
        line.startsWith("| `/")
            ? Array.from((line.split("|")[1] ?? "").matchAll(/`(\/[^`]*)`/g), (match) => match[1])
            : [],
    );
export const guestPages = ["/setup", "/login", "/reset", "/reset/confirm"];
export const publicPages = [
    ...guestPages,
    "/invitations/accept",
    "/integrations/mcp/review",
    ...["404", "500", "503", "maintenance", "coming-soon"].map((code) => "/errors/" + code),
];
const standalone = new Set(["/", "/component-preview", ...publicPages]);
const pages = [...new Set(routes.filter((path) => !standalone.has(path) && !path.includes(":")))];
export const profiles = [
    { language: "zh", theme: "light", width: 1280, height: 800 },
    { language: "en", theme: "dark", width: 1440, height: 900 },
    { language: "zh", theme: "dark", width: 1920, height: 1080 },
    { language: "en", theme: "light", width: 1280, height: 800 },
] as const;
const actions: Record<string, RegExp[]> = {
    "/execution-plans": [/^(查看计划|View plan)$/i, /^(预览执行矩阵|Preview (execution )?matrix)$/i],
    "/runtimes": [/^(查看设备详情|View device details|View device)$/i],
    "/reports": [/^(查看运行 |View (report for )?run )/i],
};
export type Sample = { path: string; state: string; result?: Awaited<ReturnType<typeof inspect>> };

const hasDetail = (path: string) => routes.some((route) => route.startsWith(path + "/:"));
const actionPath = (path: string, index: number) => path + (index ? "#matrix" : "#detail");
const hasSteps = (path: string) => path === "/resources/flows" || path === "/resources/cases";
const hasMenus = (path: string) =>
    hasDetail(path) || ["/execution-plans", "/runtimes", "/notifications"].includes(path);
export const expectedPaths = pages.flatMap((path) => [
    path,
    ...(hasDetail(path) ? [path + "/:id"] : []),
    ...(hasMenus(path) ? menuStates.map((key) => path + "#" + key) : []),
    ...(hasSteps(path) ? stepStates.map((key) => path + "/:id#" + key) : []),
    ...(path === "/resources/fixtures" ? schemaStates.map((key) => path + "/:id#" + key) : []),
    ...dialogsFor(path).map(([key]) => path + "#" + key),
    ...dialogsFor(path + "/:id").map(([key]) => path + "/:id#" + key),
    ...(actions[path] ?? []).map((_, index) => actionPath(path, index)),
]);

export function summarize(runs: Sample[][]) {
    const headings = profiles.map(({ language, theme, width }) => [language, theme, width].join(" "));
    const lines = [
        "# VeriQ 工作区界面巡检",
        "",
        "| 入口 | " + headings.join(" | ") + " |",
        "| --- |" + " --- |".repeat(profiles.length),
    ];
    const paths = new Set([...expectedPaths, ...runs.flat().map((row) => row.path)]);
    let failures = 0;
    for (const path of paths) {
        const cells = profiles.map((_, index) => {
            const rows = runs[index]?.filter((row) => row.path === path) ?? [];
            if (!rows.length && !expectedPaths.includes(path)) return "—";
            const findings = rows.flatMap(({ state, result }) => [
                ...(state === "measured" ? (result ? [] : ["未测"]) : [state]),
                ...(result?.issues ?? []),
                ...(result?.violations ?? []),
            ]);
            if (!rows.length) findings.push("未测");
            if (rows.length > 1) findings.push("重复采样");
            if (!findings.length) return "通过";
            failures++;
            return findings.join(" · ");
        });
        lines.push("| " + path + " | " + cells.join(" | ") + " |");
    }
    lines.splice(
        2,
        0,
        "计划检查 " +
            expectedPaths.length * profiles.length +
            " 项，需复核 " +
            failures +
            " 项。通过仅表示本轮自动规则未发现异常。",
        "",
    );
    return { failures, markdown: lines.join("\n") + "\n" };
}

// Live report reads use POST for the projection and cursor. Keep other run actions blocked.
export function isReportSubscription(workspace: string, method: string, path: string) {
    const prefix = `/api/v1/workspaces/${workspace}/runs/`;
    return (
        method === "POST" &&
        path.startsWith(prefix) &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/events\/stream$/i.test(path.slice(prefix.length))
    );
}

// Pass a fresh authenticated tab. No session data goes into the inventory or report.
export async function auditWorkspace(
    page: Page,
    start: string,
    profile: (typeof profiles)[number],
    record: (sample: Sample) => void | Promise<void>,
    only?: ReadonlySet<string>,
) {
    const url = new URL(start);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^https?:$/.test(url.protocol))
        throw Error("Expected local demo host");
    const { language, theme, width, height } = profile;
    await page.setViewportSize({ width, height });
    await page.addInitScript(
        ({ language, theme }) => {
            localStorage.setItem("veriq.language", language);
            localStorage.setItem("veriq.theme", theme);
        },
        { language, theme },
    );
    const workspace = url.searchParams.get("workspaceId");
    if (!workspace || !/^[-a-f0-9]{36}$/i.test(workspace)) throw Error("Supply a local demo workspaceId");
    const errors = new Set<string>();
    const queries = "/api/v1/workspaces/" + workspace + "/table-queries";
    const issued = new Set<string>();
    const labels: ReturnType<typeof tableLabels>[] = [];
    page.on("pageerror", () => errors.add("page-error"));
    page.on("response", (response) => {
        if (new URL(response.url()).origin === url.origin && response.url().includes("/api/v1/")) {
            const environment = new URL(page.url()).pathname.startsWith("/resources/environments/");
            labels.push(tableLabels(response, environment ? workspace : undefined).catch(() => []));
        }
        if (response.status() >= 400 && new URL(response.url()).pathname.startsWith("/api/"))
            errors.add("http-" + response.status());
    });
    await page.route("**/api/**", async (route) => {
        const request = route.request();
        const requested = new URL(request.url());
        if (requested.origin !== url.origin) return route.abort();
        const path = requested.pathname;
        if (path.endsWith("/notifications/stream"))
            return route.fulfill({ contentType: "text/event-stream", body: "" });
        // An editor can replace its temporary rows as related data arrives. Only touch this tab's queries.
        if (request.method() === "POST" && path === queries) {
            const response = await route.fetch();
            if (response.ok()) {
                const id = (await response.json()).id;
                if (typeof id === "string") issued.add(queries + "/" + id);
            }
            return route.fulfill({ response });
        }
        if (request.method() === "PUT" && issued.has(path)) return route.continue();
        if (request.method() === "DELETE" && issued.has(path)) {
            const response = await route.fetch();
            if (response.ok()) issued.delete(path);
            return route.fulfill({ response });
        }
        if (isReportSubscription(workspace, request.method(), path)) return route.continue();
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
            if (path === "/api/v1/audit/ui-events" && request.method() === "POST") return route.continue();
            errors.add("write-blocked-" + request.method());
            return route.abort();
        }
        if (path.endsWith("/account/preferences")) {
            const response = await route.fetch();
            if (response.ok())
                return route.fulfill({ response, json: { ...(await response.json()), language, theme } });
            return route.fulfill({ response });
        }
        return route.continue();
    });
    async function settle() {
        await page.locator("main").first().waitFor({ timeout: 8000 });
        await page.waitForFunction(
            () => document.fonts.status === "loaded" && document.querySelector("main")?.innerText.trim(),
            undefined,
            { timeout: 8000 },
        );
        await page.waitForFunction(
            () =>
                !Array.from(document.querySelectorAll<HTMLElement>("main .vq-spinner,[role=dialog] .vq-spinner")).some(
                    (s) => s.offsetHeight && !s.closest(".vq-runtime-browser-progress"),
                ),
            undefined,
            { timeout: 8000 },
        );
        await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        );
    }
    async function sample(path: string) {
        await settle();
        const result = await inspect(page, true, (await Promise.all(labels)).flat());
        if (!result.language.startsWith(language) || result.theme !== theme) errors.add("profile-mismatch");
        if (result.alerts) errors.add("alert-review");
        await record({ path, state: [...errors].join(",") || "measured", result });
        errors.clear();
    }
    const picker = page.locator('input[role="combobox"][data-workspace-id]').first();
    await page.goto(new URL("/reports?workspaceId=" + workspace, url.origin).href);
    await page
        .locator('input[data-workspace-id="' + workspace + '"]')
        .first()
        .waitFor({ timeout: 15000 });
    await settle();
    for (const path of pages) {
        if (only && !only.has(path)) continue;
        labels.length = 0;
        errors.clear();
        let current = path;
        try {
            const target = new URL(path, url.origin);

            await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 20000 });
            await page.locator(".vq-user-trigger").first().waitFor({ timeout: 8000 });
            await settle();
            if (new URL(page.url()).pathname !== path) {
                await record({ path, state: "redirect" });
                continue;
            }
            if ((await picker.getAttribute("data-workspace-id", { timeout: 2500 })) !== workspace) {
                await record({ path, state: "wrong-workspace" });
                continue;
            }
            await sample(path);
            const visit = (base: string) => async (key: string, open: () => Promise<void>) => {
                current = base + "#" + key;
                await open();
                await sample(current);
                current += "-close";
            };
            const dialogVisit = (base: string) => async (key: string, open: () => Promise<void>) => {
                try {
                    await visit(base)(key, open);
                } catch (error) {
                    if (
                        !(error instanceof Error) ||
                        (error.name !== "TimeoutError" && error.message !== "disabled-opener")
                    )
                        throw error;
                    await record({
                        path: current,
                        state: error.message === "disabled-opener" ? "disabled-opener" : "open-timeout",
                    });
                    return false as const;
                }
            };
            if (hasMenus(path)) await inspectMenus(page, visit(path));
            await inspectDialogs(page, path, dialogVisit(path));
            if (hasDetail(path)) {
                current = path + "/:id";
                const link =
                    path === "/resources/datasets"
                        ? await staticDatasetLink(page, workspace)
                        : page.locator("main tbody a[href]").first();
                if (!link) {
                    await record({ path: current, state: "no-static-dataset-with-fields-and-rows" });
                    continue;
                }
                const href = await link.getAttribute("href", { timeout: 2000 }).catch(() => null);
                const detail = href && new URL(href, url.origin);
                if (!detail || detail.origin !== url.origin || !detail.pathname.startsWith(path + "/")) {
                    await record({ path: current, state: "no-detail" });
                    continue;
                }
                // Leave via the application router to release per-editor temporary query leases.
                await link.click({ timeout: 8000 });
                await page.waitForURL((u) => u.pathname === detail.pathname, { timeout: 10000 });
                await page.locator("main [role=tabpanel]:visible").first().waitFor({ timeout: 12000 });
                try {
                    await sample(current);
                    const detailPath = path + "/:id";
                    await inspectDialogs(page, detailPath, dialogVisit(detailPath));
                    if (hasSteps(path)) await inspectStep(page, visit(detailPath));
                    if (path === "/resources/fixtures") await inspectSchemas(page, visit(detailPath));
                } finally {
                    await page.goBack({ timeout: 10000 });
                    await page.waitForURL((u) => u.pathname === path, { timeout: 8000 });
                    await page.locator("main tbody a[href]").first().waitFor({ timeout: 10000 });
                    const deadline = Date.now() + 5000;
                    while (issued.size && Date.now() < deadline)
                        await new Promise((resolve) => setTimeout(resolve, 100));
                }
                if (issued.size) {
                    await record({ path: path + "/:id#cleanup", state: "temporary-query-release-pending" });
                    return;
                }
            }
            for (const [index, name] of (actions[path] ?? []).entries()) {
                current = actionPath(path, index);
                const opener = page.locator("main tbody:visible").getByRole("button", { name }).first();
                if (!(await opener.isVisible())) {
                    await record({ path: current, state: "no-action" });
                    continue;
                }
                await opener.click({ timeout: 10000 });
                if (path === "/reports") await page.waitForURL((u) => u.searchParams.has("runId"), { timeout: 5000 });
                else await page.locator('[role="dialog"]').first().waitFor({ timeout: 5000 });
                if (path === "/reports") await page.locator(".report-summary").first().waitFor({ timeout: 10000 });
                if (index) await page.locator('[role="dialog"] table tbody tr').first().waitFor({ timeout: 10000 });
                await sample(current);
                if (path !== "/reports") {
                    await page.keyboard.press("Escape");
                    await page.locator('[role="dialog"]').first().waitFor({ state: "hidden", timeout: 4000 });
                }
            }
        } catch (error) {
            await record({
                path: current,
                state: [
                    error instanceof Error
                        ? error.message.includes("focus-return")
                            ? "focus-return"
                            : error.name
                        : "unavailable",
                    ...errors,
                ].join(","),
            });
            if (issued.size) return;
        }
    }
}
