import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "@playwright/test";
import * as policy from "../src/browser/policy.ts";
import { doctor } from "../src/diagnostics/doctor.ts";
import { ExecutionSupervisor, type SupervisorOptions } from "../src/execution/supervisor.ts";

/**
 * 用补丁升降、不同构建号和非正规版本号验证本机兼容范围，并确认随包浏览器仍要求精确版本。
 */
test("Chromium version policy accepts newer patches only in the pinned build", () => {
    const pinned = "158.0.8127.18";
    assert.equal(policy.chromiumVersionAllowed(pinned, "pinned"), true);
    assert.equal(policy.chromiumVersionAllowed("158.0.8127.19", "pinned"), false);
    for (const version of [pinned, "158.0.8127.19", "158.0.8127.100"])
        assert.equal(policy.chromiumVersionAllowed(version, "local-patch"), true, version);
    for (const version of [
        "158.0.8127.17",
        "158.0.8128.18",
        "158.1.8127.18",
        "159.0.8127.18",
        "158.0.8127.019",
        "158.0.8127.19\n",
        "158.0.8127.19-test",
        "158.0.8127.9007199254740993",
    ])
        assert.equal(policy.chromiumVersionAllowed(version, "local-patch"), false, version);
});

/**
 * 在版本匹配、版本拒绝和页面交互失败的情况下检查实际启动回调，只有沙箱页面自检成功才报告就绪。
 */
test("doctor applies its version policy to the sandboxed browser probe", async (t) => {
    let interactionWorks = true;
    const launch = t.mock.method(chromium, "launch", async () => {
        let clicked = false;
        return {
            version: () => "158.0.8127.19",
            newPage: async () => ({
                setContent: async () => {},
                title: async () => "VeriQ doctor",
                getByRole: () => ({
                    click: async () => {
                        clicked = true;
                    },
                    textContent: async () => (clicked && interactionWorks ? "Complete" : "Check"),
                }),
            }),
            close: async () => {},
        } as unknown as Awaited<ReturnType<typeof chromium.launch>>;
    });
    const executablePath = process.execPath;
    const source = await doctor({ executablePath, browserVersionPolicy: "local-patch" });
    for (const name of ["@veriq/compiler", "@veriq/runner-sdk"]) {
        const packageCheck = source.checks.find((item) => item.name === name);
        assert.deepEqual(packageCheck, { name, ok: true, detail: "0.1.0" });
    }
    assert.equal(source.browserVersion, "158.0.8127.19");
    assert.equal(source.checks.find((item) => item.name === "browser launch")?.ok, true);

    const installed = await doctor({ executablePath, browserVersionPolicy: "pinned" });
    assert.equal(installed.browserVersion, undefined);
    assert.equal(installed.checks.find((item) => item.name === "browser version")?.ok, false);
    assert.equal(installed.capabilities, undefined);

    interactionWorks = false;
    const failedInteraction = await doctor({ executablePath, browserVersionPolicy: "local-patch" });
    assert.equal(failedInteraction.checks.find((item) => item.name === "browser launch")?.ok, false);
    assert.equal(failedInteraction.browserVersion, undefined);
    assert.equal(failedInteraction.capabilities, undefined);
    assert.ok(launch.mock.calls.every(({ arguments: [options] }) => options?.chromiumSandbox === true));
});

/**
 * Runtime 的可信宿主配置仍须严格拒绝非枚举模式，避免拼写错误或宽松布尔转换把原本预期的无头任务意外变成可见浏览器执行。
 */
test("supervisor rejects invalid private browser modes before accepting any Attempt", () => {
    for (const browserMode of [false, true, null, "", "HEADLESS", "headed\n", {}, 1]) {
        assert.throws(
            () =>
                new ExecutionSupervisor({
                    root: "/unused",
                    client: {} as SupervisorOptions["client"],
                    releaseDirectory: "/unused",
                    browserExecutable: "/unused",
                    browserMode,
                } as unknown as SupervisorOptions),
            /INVALID_BROWSER_MODE/,
        );
    }
});

/**
 * 已知无头专用分发不能成为有头候选，未知重命名也不获得完整浏览器资格；官方完整发行的名称只用于窄类型识别，授权仍由原有
 * 库存、版本与内容哈希校验承担，不能把名称识别结果当作安装发行的真实性证明。
 */
test("browser distribution identifies known headless shells and official full Chromium names", async () => {
    assert.equal(typeof policy.browserDistribution, "function");
    for (const name of ["chrome-headless-shell", "headless_shell", "headless_shell.exe", "custom-shell"]) {
        assert.equal(policy.browserDistribution(`/trusted/${name}`), "headless-shell");
        await assert.rejects(
            policy.requireBrowserExecutableMode(`/trusted/${name}`, "headed"),
            /HEADED_BROWSER_REQUIRED/,
        );
        assert.equal(await policy.requireBrowserExecutableMode(`/trusted/${name}`, "headless"), `/trusted/${name}`);
    }
    for (const name of ["chrome", "chrome.exe", "Chromium", "chromium.exe", "Google Chrome for Testing"]) {
        assert.equal(policy.browserDistribution(`/trusted/${name}`), "headed");
    }
    assert.equal(policy.browserDistribution("/trusted/renamed-browser"), "unknown");
    await assert.rejects(
        policy.requireBrowserExecutableMode("/trusted/renamed-browser", "headed"),
        /HEADED_BROWSER_REQUIRED/,
    );
});
