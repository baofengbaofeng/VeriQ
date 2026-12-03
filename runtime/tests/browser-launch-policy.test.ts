import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, writeFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeBrowserMode, requireBrowserExecutableMode } from "../src/browser/policy.ts";
import { updatePrivate } from "../src/host/private-files.ts";
import { doctor } from "../src/diagnostics/doctor.ts";

/**
 * Diagnostics actually start a trusted test executable that records argv, verifying that Playwright's final
 * generated arguments do not disable the sandbox; the executable itself fails to start, so it cannot report the
 * browser as available, and the real OS sandbox is still accepted by full business tests on each platform.
 */
for (const browserMode of ["headless", "headed"] as const) {
    test(`doctor ${browserMode} preserves sandbox and does not inherit host secrets`, async () => {
        const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-browser-policy-"));
        const executablePath = join(root, "chrome");
        const argvPath = join(root, "argv");
        const envPath = join(root, "env");
        const previous = {
            VERIQ_DEVICE_TOKEN: process.env.VERIQ_DEVICE_TOKEN,
            DISPLAY: process.env.DISPLAY,
            XAUTHORITY: process.env.XAUTHORITY,
        };
        process.env.VERIQ_DEVICE_TOKEN = "must-not-reach-browser";
        process.env.DISPLAY = ":123.0";
        process.env.XAUTHORITY = "/tmp/veriq-policy-authority";
        try {
            await writeFile(
                executablePath,
                `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvPath}'\n` +
                    `printf '%s|%s|%s' "$VERIQ_DEVICE_TOKEN" "$DISPLAY" "$XAUTHORITY" > '${envPath}'\nexit 1\n`,
                { mode: 0o700 },
            );
            const result = await doctor({ executablePath, browserMode } as Parameters<typeof doctor>[0]);
            const args = (await readFile(argvPath, "utf8")).split("\n");
            assert.equal(args.includes("--no-sandbox"), false);
            assert.equal(
                args.some((arg) => arg.startsWith("--headless")),
                browserMode === "headless",
            );
            assert.equal(
                await readFile(envPath, "utf8"),
                process.platform === "linux" && browserMode === "headed" ? "|:123.0|/tmp/veriq-policy-authority" : "||",
            );
            assert.equal(result.checks.find((check) => check.name === "browser launch")?.ok, false);
            assert.equal(result.capabilities, undefined);
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            await rm(root, { recursive: true, force: true });
        }
    });
}

/**
 * Real private configuration read/write covers first-time default, explicit selection, and restart readback with
 * the option omitted; an invalid stored profile must not be misread as the headless default or silently overwritten
 * by the startup process.
 */
test("private Runtime browser mode persists explicit choices across restarts", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-browser-config-"));
    try {
        assert.equal(await runtimeBrowserMode(root), "headless");
        assert.equal(await runtimeBrowserMode(root, "headed"), "headed");
        assert.equal(await runtimeBrowserMode(root), "headed");
        await assert.rejects(runtimeBrowserMode(root, "headless\n"), /INVALID_BROWSER_MODE/);
        assert.equal(await runtimeBrowserMode(root), "headed");
        assert.equal(await runtimeBrowserMode(root, "headless"), "headless");
        assert.equal(await runtimeBrowserMode(root), "headless");
        for (const value of [{}, [], { browserMode: false }, { browserMode: "headed", extra: true }]) {
            await updatePrivate(root, "runtime-browser.json", () => value);
            await assert.rejects(runtimeBrowserMode(root), /INVALID_BROWSER_MODE/);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * A real CLI child process covers the full chain of option parsing, persistence, and restart readback, and
 * Doctor's failing probe still records the final arguments; omitting the option must preserve headed mode, and an
 * invalid explicit option must be rejected before browser startup while retaining the previous valid configuration.
 */
test("CLI browser-mode persists explicit mode and reuses it when the option is omitted", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-browser-cli-"));
    const executablePath = join(root, "chrome");
    const argvPath = join(root, "argv");
    try {
        await writeFile(executablePath, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvPath}'\nexit 1\n`, { mode: 0o700 });
        for (const [explicit, expected] of [
            ["headed", "headed"],
            [undefined, "headed"],
            ["headless", "headless"],
        ] as const) {
            const child = spawnSync(
                process.execPath,
                [
                    "--import",
                    "tsx",
                    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
                    "--config-dir",
                    root,
                    ...(explicit ? ["--browser-mode", explicit] : []),
                    "doctor",
                    "--browser-executable",
                    executablePath,
                ],
                { encoding: "utf8", env: { ...process.env, DISPLAY: ":123.0" } },
            );
            assert.equal(child.error, undefined);
            assert.equal(child.status, 1, "The diagnostic observer is not a browser");
            assert.equal(await runtimeBrowserMode(root), expected);
            assert.equal((await readFile(argvPath, "utf8")).includes("--headless"), expected === "headless");
            assert.equal((await readFile(argvPath, "utf8")).includes("--no-sandbox"), false);
        }
        await writeFile(argvPath, "");
        const rejected = spawnSync(
            process.execPath,
            [
                "--import",
                "tsx",
                fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
                "--config-dir",
                root,
                "--browser-mode",
                "HEADLESS",
                "doctor",
                "--browser-executable",
                executablePath,
            ],
            { encoding: "utf8" },
        );
        assert.equal(rejected.status, 1);
        assert.match(rejected.stderr, /INVALID_BROWSER_MODE/);
        assert.equal(await runtimeBrowserMode(root), "headless");
        assert.equal(await readFile(argvPath, "utf8"), "");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * A headless-only executable must not be started by Doctor when headed mode is selected, even if it exists and is
 * runnable; the headless path with the same file still keeps the existing diagnostic behavior, and a real startup
 * marker ensures rejection happens before derivation rather than through post-render failure classification or a
 * silent fallback.
 */
test("doctor rejects a known headless shell in headed mode before spawning it", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-headed-shell-"));
    const executablePath = join(root, "chrome-headless-shell");
    const marker = join(root, "launched");
    try {
        await writeFile(executablePath, `#!/bin/sh\nprintf launched > '${marker}'\nexit 1\n`, { mode: 0o700 });
        const headed = await doctor({ executablePath, browserMode: "headed" });
        assert.equal(headed.checks.find((check) => check.name === "browser launch")?.ok, false);
        await assert.rejects(readFile(marker), { code: "ENOENT" });
        const headless = await doctor({ executablePath, browserMode: "headless" });
        assert.equal(headless.checks.find((check) => check.name === "browser launch")?.ok, false);
        assert.equal(await readFile(marker, "utf8"), "launched");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * Browser mode is only a startup configuration intent and must not be committed to the private profile before
 * credential mode and headless-service compatibility have passed; after a real CLI rejection, the previous
 * generation configuration is checked byte by byte to prevent a failed startup from permanently changing the
 * execution mode of subsequent Runtime runs.
 */
test("rejected CLI credential configuration preserves the previous private browser mode bytes", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-mode-reject-"));
    try {
        await runtimeBrowserMode(root, "headless");
        const previous = await readFile(join(root, "runtime-browser.json"));
        for (const [credentialOptions, expected] of [
            [["--credential-mode", "unsupported"], /CREDENTIAL_MODE_INVALID/],
            [["--credential-mode", "os-vault"], /RUNTIME_VAULT_CAPABILITY_UNVERIFIED/],
            [
                [
                    "--credential-mode",
                    "restricted-file",
                    "--managed-service-uid",
                    "1",
                    "--persistent-volume",
                    root,
                    "--acknowledge-unencrypted-storage",
                ],
                /VAULT_PLATFORM_UNSUPPORTED|RESTRICTED_FILE_CONTEXT_REQUIRED/,
            ],
        ] as const) {
            const child = spawnSync(
                process.execPath,
                [
                    "--import",
                    "tsx",
                    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
                    "--config-dir",
                    root,
                    "--browser-mode",
                    "headed",
                    ...credentialOptions,
                    "doctor",
                ],
                { encoding: "utf8" },
            );
            assert.equal(child.status, 1);
            assert.match(child.stderr, expected);
            assert.deepEqual(await readFile(join(root, "runtime-browser.json")), previous);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * An ordinary chrome alias in a tools directory must not mask the actual headless-only target, and Doctor must
 * reject it before real derivation; a normal alias pointing to the full Chrome form is still resolved as the same
 * actual target, so headed-admission errors must not be hidden by banning symlinks wholesale.
 */
test("headed admission resolves browser aliases and rejects a headless-only target before doctor spawn", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-browser-alias-"));
    const shell = join(root, "chrome-headless-shell");
    const alias = join(root, "chrome");
    const marker = join(root, "launched");
    try {
        await writeFile(shell, `#!/bin/sh\nprintf launched > '${marker}'\nexit 1\n`, { mode: 0o700 });
        await symlink(shell, alias);
        const result = await doctor({ executablePath: alias, browserMode: "headed" });
        assert.equal(result.checks.find((check) => check.name === "browser launch")?.ok, false);
        await assert.rejects(readFile(marker), { code: "ENOENT" });
        await assert.rejects(requireBrowserExecutableMode(alias, "headed"), /HEADED_BROWSER_REQUIRED/);
        const full = join(root, "chromium");
        const fullAlias = join(root, "chrome.exe");
        await writeFile(full, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
        await symlink(full, fullAlias);
        assert.equal(await requireBrowserExecutableMode(fullAlias, "headed"), full);
        assert.equal(await requireBrowserExecutableMode(alias, "headless"), alias);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
