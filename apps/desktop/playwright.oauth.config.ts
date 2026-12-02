import { defineConfig } from "@playwright/test";

/**
 * 员工 OAuth 专项只启动本任务的回环授权服务和独立 Electron 档案，不调用会清理共享数据库的既有安装验收夹具。
 */
export default defineConfig({
    testDir: "./tests",
    testMatch: ["oauth.e2e.ts", "operation-audit.e2e.ts"],
    workers: 1,
    retries: 0,
    timeout: 60000,
    outputDir: process.env.VERIQ_DESKTOP_EVIDENCE
        ? `${process.env.VERIQ_DESKTOP_EVIDENCE}/oauth-results`
        : "../../.superpowers/employee-oauth/e2e-results",
    reporter: [["line"]],
});
