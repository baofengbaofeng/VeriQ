/**
 * The real online business fixture shares the same frozen engine, HTTP control fixture, and upload digest
 * verification with the Mac source suite, while Linux still verifies the kernel's full descendant scope; this
 * entry preserves the existing failure, retry-success, lost-activation, and restricted Trace regressions, without
 * depending on any paid model or external platform.
 */
import { test } from "node:test";
import { mkdtemp, writeFile, rm, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onlineBusiness } from "./fixtures/business-engine.ts";
test(
    "actual approved generated TS runs with fresh browser/fixture/workdir and real restricted traces",
    { timeout: 180000 },
    async () => {
        await onlineBusiness();
    },
);

/**
 * A real online Attempt, with the browser prerequisite removed, still goes through the real manifest, lease, and
 * controlled executor, and must fail closed before activation, business credential resolution, identity lookup,
 * and fixture invocation; the missing-browser error must not be delayed until business side effects have already
 * occurred.
 */
test(
    "missing sandboxed browser fails an online Attempt before credentials or fixtures",
    { timeout: 180000 },
    async () => {
        await onlineBusiness({ browserExecutable: "/absent/veriq-browser", expectPreflightFailure: true });
    },
);

/**
 * When the executable exists but Chromium cannot start, the real Playwright worker must fail before the SDK
 * requests business credentials or fixtures; the actual guardian has already been derived, so the stop proof must
 * preserve the full descendant scope and must not be rewritten as a process that never started.
 */
test(
    "real browser launch rejection closes the owned Attempt before credentials or fixtures",
    { timeout: 180000 },
    async () => {
        await onlineBusiness({ browserExecutable: "/usr/bin/false", expectBrowserStartFailure: true });
    },
);

/**
 * A headed Linux task lacking a local session display connection must be rejected before startup; the test
 * removes only the current case's display variables and restores the original values. It must not silently
 * downgrade the headed choice to headless, nor request business credentials from the platform before discovering
 * that no window can be opened.
 */
test("headed Attempt without a display fails before credentials or fixtures", { timeout: 180000 }, async () => {
    const previous = process.env.DISPLAY;
    delete process.env.DISPLAY;
    try {
        await onlineBusiness({
            browserMode: "headed",
            expectPreflightFailure: true,
            expectedPreflightReason: "VISIBLE_DISPLAY_UNAVAILABLE",
        });
    } finally {
        if (previous === undefined) delete process.env.DISPLAY;
        else process.env.DISPLAY = previous;
    }
});

/**
 * A Linux controlled TEST must not interpret an existing headless-only executable as a headed browser; the real
 * control plane and business fixture must still see zero authentication and zero side effects. The candidate is
 * used only to test rejection ordering and must not grant runtime release or source trust just because the test
 * file is executable.
 */
test("headed shell alias fails before credentials or fixtures", { timeout: 180000 }, async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-headed-shell-"));
    const browserExecutable = join(root, "chrome-headless-shell");
    try {
        await writeFile(browserExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
        const alias = join(root, "chrome");
        await symlink(browserExecutable, alias);
        await onlineBusiness({
            browserExecutable: alias,
            browserMode: "headed",
            expectPreflightFailure: true,
            expectedPreflightReason: "HEADED_BROWSER_REQUIRED",
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
