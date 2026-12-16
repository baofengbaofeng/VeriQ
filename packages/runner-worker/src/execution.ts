import type { DatasetChannel } from "./datasets.ts";
import { Capture } from "./capture.ts";
import { Downloads } from "./downloads.ts";
import { archiveVideo } from "./video.ts";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "@playwright/test";
import type { Event, Outcome } from "./protocol.ts";

export const engine = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
const require = createRequire(import.meta.url);

export async function execute(
    data: unknown,
    emit: (event: Event) => void,
    observed: Promise<void>,
    managed = false,
    readHttpDataset?: DatasetChannel["read"],
) {
    if (
        !process.versions.node.startsWith("24.") ||
        !["linux-x64", "darwin-x64", "darwin-arm64", "win32-x64"].includes(`${process.platform}-${process.arch}`) ||
        require("@playwright/test/package.json").version.split(".")[0] !== "1"
    ) {
        emit({ type: "ERROR", code: "ENGINE_MISMATCH" });
        return;
    }
    // Loading the Playwright runtime belongs to the activated execution budget.
    const { chromium, expect } = await import("@playwright/test");
    let browser: Browser;
    try {
        // The runtime fixes the mode before activation. Never trust case input.
        browser = await chromium.launch({
            headless: process.env.VERIQ_HEADLESS !== "0",
            chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1",
            downloadsPath: resolve("downloads"),
            timeout: 15000,
        });
    } catch {
        emit({ type: "ERROR", code: "ENGINE_UNAVAILABLE" });
        return;
    }
    if (browser.version().split(".")[0] !== "158") {
        await browser.close();
        emit({ type: "ERROR", code: "ENGINE_MISMATCH" });
        return;
    }
    let crashed = false;
    const crash = () => {
        if (crashed) return;
        crashed = true;
        emit({ type: "ERROR", code: "BROWSER_CRASH" });
    };
    browser.once("disconnected", crash);
    emit({ type: "STEP_STARTED" });
    // Register the single browser child before video capture starts a second (ffmpeg) child.
    // On macOS the supervisor needs a live child of this worker to register
    // NOTE_EXIT. Even top-level module code must wait for its acknowledgement.
    if (process.platform === "darwin") await observed;
    if (crashed) return;
    // Only the operator of the Agent can opt in. Never read capture policy from case data.
    const entry = resolve("workspace/test.mjs");
    // Protected sessions cannot enter ordinary traces, video, downloads or screenshots.
    const payload = managed ? (data as { context: unknown }).context : data;
    const flag =
        payload && typeof payload === "object" && "_veriqSensitive" in payload ? payload._veriqSensitive : undefined;
    if (payload && typeof payload === "object" && "_veriqSensitive" in payload)
        Reflect.deleteProperty(payload, "_veriqSensitive");
    const collect = flag === false || (flag === undefined && !managed);
    const record = collect && !managed && process.env.VERIQ_RECORD_VIDEO === "1";
    const context = await browser.newContext(
        record
            ? {
                  recordVideo: {
                      dir: resolve("tmp/video"),
                      size: { width: 800, height: 450 },
                  },
              }
            : {},
    );
    const capture = collect ? new Capture(context) : undefined;
    if (!managed) await capture?.start();
    let result: unknown;
    const page = await context.newPage();
    const downloads = collect && !managed && process.env.VERIQ_RECORD_DOWNLOADS === "1" ? new Downloads() : null;
    if (downloads) page.on("download", downloads.observe);
    const video = record ? page.video() : null;
    page.once("crash", crash);
    let outcome: Outcome = "PASSED";
    try {
        if (managed) {
            const sdk = await import(new URL("../../runner-sdk/src/managed.mjs", import.meta.url).href);
            const completed = await sdk.run(
                page,
                (data as { artifact: unknown }).artifact,
                data,
                readHttpDataset,
                capture,
            );
            result = completed.result;
            emit({ type: "CASE_RESULT", result: completed.summary });
            outcome = completed.outcome;
        } else {
            const test = await import(pathToFileURL(entry).href);
            await test.default({ page, data, expect });
        }
    } catch (error) {
        // The matcher may contain page content, credentials or test data.
        outcome = error instanceof Error && "matcherResult" in error ? "FAILED" : "ERROR";
    }
    if (crashed) return;
    emit({ type: "STEP_FINISHED", outcome });
    if (capture) {
        await capture.stop();
        emit({ type: (await capture.publish(result)) ? "ARTIFACT" : "ARTIFACT_MISSING", name: "trace.zip" });
    }
    if (managed || !collect) {
        browser.removeListener("disconnected", crash);
        await context.close();
        await browser.close();
        if (outcome === "ERROR") emit({ type: "ERROR", code: "SCRIPT_ERROR" });
        else emit({ type: "COMPLETED", outcome });
        return;
    }
    if (downloads) {
        page.off("download", downloads.observe);
        const type = await downloads.archive();
        if (type) emit({ type, name: "downloads.tar" });
    }
    // Preserve the observed outcome even when evidence collection fails.
    if (!page.isClosed()) {
        await page
            .screenshot({
                path: resolve("evidence/screenshot.png"),
                mask: [page.locator('input[type="password"]')],
                timeout: 3000,
            })
            .then(
                () => emit({ type: "ARTIFACT", name: "screenshot.png" }),
                () => emit({ type: "ARTIFACT_MISSING", name: "screenshot.png" }),
            );
    } else emit({ type: "ARTIFACT_MISSING", name: "screenshot.png" });
    if (video) {
        // Closing the context flushes the encoder before the Supervisor hashes the file.
        await context
            .close()
            .then(async () => {
                await archiveVideo(await video.path());
                emit({ type: "ARTIFACT", name: "video.webm" });
            })
            .catch(() => emit({ type: "ARTIFACT_MISSING", name: "video.webm" }));
        await video.delete().catch(() => undefined);
    } else if (record) emit({ type: "ARTIFACT_MISSING", name: "video.webm" });
    browser.removeListener("disconnected", crash);
    await browser.close();
    if (crashed) return;
    if (outcome === "ERROR") emit({ type: "ERROR", code: "SCRIPT_ERROR" });
    else emit({ type: "COMPLETED", outcome });
}
