import { defineConfig } from "@playwright/test";
/**
 * 独立浏览器只挂载真实桌面组件并使用受控的延迟 IPC，不启动平台、数据库或原生维护，结果独立保存到本次任务临时目录。
 */
export default defineConfig({
    testDir: ".",
    testMatch: "renderer-feedback.spec.ts",
    workers: 1,
    retries: 0,
    outputDir: "/private/tmp/veriq-console-consistency/desktop-browser-results",
    reporter: "list",
    use: {
        baseURL: "http://127.0.0.1:5278",
        viewport: { width: 1280, height: 800 },
        launchOptions: { executablePath: process.env.VERIQ_TEST_CHROMIUM },
    },
    webServer: {
        cwd: new URL("..", import.meta.url).pathname,
        command: "pnpm exec vite --config tests/renderer-feedback.vite.ts",
        url: "http://127.0.0.1:5278/tests/renderer-feedback.html",
        reuseExistingServer: false,
    },
});
