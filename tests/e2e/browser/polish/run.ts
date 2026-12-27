import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { sep } from "node:path";
import { pathToFileURL } from "node:url";
import { auditWorkspace, profiles, summarize, type Sample } from "./workspace.ts";

// An interactive login or an existing private test session belongs to this local browser only.
const base = new URL(process.env.VERIQ_POLISH_ORIGIN ?? "http://127.0.0.1:5173");
if (
    !["localhost", "127.0.0.1"].includes(base.hostname) ||
    !/^https?:$/.test(base.protocol) ||
    base.username ||
    base.password
)
    throw Error("Expected a local demo origin");
const workspace = process.env.VERIQ_POLISH_WORKSPACE;
if (!workspace || !/^[-a-f0-9]{36}$/i.test(workspace))
    throw Error("Set VERIQ_POLISH_WORKSPACE to the demo workspace UUID");
const start = new URL("/reports?workspaceId=" + workspace, base).href;
const folder = process.env.VERIQ_POLISH_OUTPUT
    ? pathToFileURL(process.env.VERIQ_POLISH_OUTPUT + sep)
    : new URL("../../../../apps/web/test-results/polish/workspace/", import.meta.url);
mkdirSync(folder, { recursive: true });
const state = process.env.VERIQ_POLISH_STATE;
const browser = await chromium.launch({ headless: !!state, executablePath: process.env.VERIQ_TEST_CHROMIUM });
try {
    const login = await browser.newPage({ storageState: state });
    if (!state) console.log("Sign in to the local demo in the opened browser.");
    await login.goto(start);
    await login
        .locator(".vq-user-trigger")
        .first()
        .waitFor({ timeout: state ? 15000 : 180000 });
    const storageState = await login.context().storageState();
    await login.close();
    const runs: Sample[][] = [];
    for (const profile of profiles) {
        const page = await browser.newPage({ storageState, locale: profile.language === "zh" ? "zh-CN" : "en-US" });
        const name = [profile.language, profile.theme, profile.width].join("-");
        try {
            const rows: Sample[] = [];
            runs.push(rows);
            await auditWorkspace(page, start, profile, (row) => {
                rows.push(row);
                if (row.state !== "measured" || row.result?.issues.length || row.result?.violations.length) {
                    console.log(
                        name,
                        row.path,
                        row.state,
                        ...(row.result?.issues ?? []),
                        ...(row.result?.violations ?? []),
                    );
                }
                writeFileSync(new URL(name + ".json", folder), JSON.stringify({ profile, rows }, null, 2));
            });
            if (!rows.length) throw Error("No routes in inventory");
            console.log(name, rows.length, "entries");
        } finally {
            writeFileSync(new URL("summary.md", folder), summarize(runs).markdown);
            await page.close();
        }
    }
    if (summarize(runs).failures) process.exitCode = 1;
} finally {
    await browser.close();
}
