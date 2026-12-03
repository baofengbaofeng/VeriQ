import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "@playwright/test";
import * as policy from "../src/browser/policy.ts";
import { doctor } from "../src/diagnostics/doctor.ts";
import { ExecutionSupervisor, type SupervisorOptions } from "../src/execution/supervisor.ts";

/**
 * Verifies the local compatibility range using patch upgrades and downgrades, differing build numbers,
 * and non-canonical version strings, and confirms the bundled browser still requires an exact version.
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
 * Checks the actual launch callback under version match, version rejection, and page interaction failure;
 * readiness is reported only when the sandboxed page self-check succeeds.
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
 * Runtime's trusted host configuration must still strictly reject non-enumerated modes, so that a typo or loose
 * boolean conversion cannot accidentally turn an intended headless task into visible browser execution.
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
 * A known headless-only distribution cannot become a headed candidate, and an unknown rename does not gain
 * full browser eligibility; official full-distribution names are used only for narrow type recognition, while
 * authorization remains with the existing inventory, version, and content-hash checks, so a name match must not
 * be treated as proof of the authenticity of an installed distribution.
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
