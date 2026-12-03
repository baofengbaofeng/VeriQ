import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { browserMode, requireBrowserExecutableMode, type BrowserMode } from "./policy.ts";
import { workerEnvironment } from "../execution/worker-environment.ts";

/**
 * The self-check launches a sandboxed browser in the mode selected by the execution side; the environment contains
 * only the existing narrow allowlist, and cancellation or sandbox unavailability fails directly.
 */
export async function browserReadiness(options: {
    executablePath: string;
    browserMode?: BrowserMode;
    signal?: AbortSignal;
    runnerExecutable?: string;
    temporaryDirectory?: string;
}): Promise<{ version: string; rendered: boolean }> {
    const headless = browserMode(options.browserMode) === "headless";
    options.signal?.throwIfAborted();
    const executablePath = await requireBrowserExecutableMode(options.executablePath, options.browserMode);
    const root = await mkdtemp(join(await realpath(options.temporaryDirectory ?? tmpdir()), "veriq-browser-probe-"));
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const cancel = () => void browser?.close().catch(() => {});
    try {
        const environment = workerEnvironment(root, "", headless, process.env, {
            ...(options.runnerExecutable ? { runnerExecutable: options.runnerExecutable } : {}),
        });
        delete environment.VERIQ_EXECUTION_CONTEXT_MODULE;
        browser = await chromium.launch({
            executablePath,
            chromiumSandbox: true,
            headless,
            timeout: 10_000,
            env: environment,
        });
        options.signal?.addEventListener("abort", cancel, { once: true });
        options.signal?.throwIfAborted();
        const page = await browser.newPage();
        await page.setContent(
            "<title>VeriQ doctor</title><button onclick=\"this.textContent = 'Complete'\">Check</button>",
            { timeout: 5_000 },
        );
        const button = page.getByRole("button", { name: "Check" });
        await button.click({ timeout: 5_000 });
        const result = {
            version: browser.version(),
            rendered:
                (await page.title()) === "VeriQ doctor" &&
                (await page.getByRole("button").textContent({ timeout: 5_000 })) === "Complete",
        };
        options.signal?.throwIfAborted();
        return result;
    } finally {
        options.signal?.removeEventListener("abort", cancel);
        await browser?.close();
        await rm(root, { recursive: true, force: true });
    }
}
