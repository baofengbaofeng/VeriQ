/**
 * This file performs a real self-check of the runtime environment: it verifies a stable standalone Node24.x, the engine
 * package, Chromium rendering, and an optional control Origin; the result is not trust proof (doctor).
 */

import { browserReadiness } from "../browser/readiness.ts";
import {
    browserMode,
    chromiumVersionAllowed,
    type BrowserMode,
    type ChromiumVersionPolicy,
} from "../browser/policy.ts";
import { diagnosticFetch } from "./log.ts";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { chromium } from "@playwright/test";
import { controlOrigin } from "../agent/enrollment.ts";
import type { Capabilities } from "../agent/enrollment.ts";
import { isIndependentNode24 } from "../distribution/node-version.ts";
import type { EngineRelease } from "../execution/release.ts";
import { verifiedNativeAddon } from "../distribution/native-capability.ts";
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { requireDarwinSource, type DarwinSourceCapability } from "../execution/darwin-source.ts";

/**
 * The public interface DoctorResult stores the name/ok/detail of each check and optional capabilities; ok only means
 * the probe passed, not authorization (DoctorResult).
 */
export interface DoctorResult {
    ok: boolean;
    checks: { name: string; ok: boolean; detail: string }[];
    capabilities?: Capabilities;
    browserVersion?: string;
}

/**
 * The self-check and capability declaration share the same platform and architecture judgment. Mac may report the
 * actual architecture only after passing the release inventory and native probe.
 */
export function doctorPlatform(os: NodeJS.Platform, architecture: string, installedMac: boolean) {
    if ((os === "linux" || os === "win32") && architecture === "x64") return { os, arch: architecture } as const;
    if (os === "darwin" && installedMac && (architecture === "x64" || architecture === "arm64"))
        return { os, arch: architecture } as const;
    return undefined;
}
/**
 * The public function doctor actually measures the Node version, engine/SDK packages, and Chromium launch rendering,
 * and optionally probes control Origin connectivity (doctor). The returned capabilities are only for diagnostic
 * display.
 */
export async function doctor(
    options: {
        server?: string | undefined;
        browserMode?: BrowserMode;
        executablePath?: string | undefined;
        signal?: AbortSignal | undefined;
        /**
         * An installed release may require the actual browser to return an exact version and cannot report the pinned
         * execution capability just because another browser can also render the page; this requirement only adds
         * identity validation and does not change the existing launch arguments, sandbox policy, or device trust level.
         */
        expectedBrowserVersion?: string;
        browserVersionPolicy?: ChromiumVersionPolicy;
        /**
         * The release context accepts only the component versions extracted after the caller has verified the entire
         * inventory, avoiding false reports caused by an unparseable source package after packaging; this field is not
         * by itself signature or hash proof, and when absent the original package resolution path and
         * compatible-version checks are still used.
         */
        distribution?: Pick<
            EngineRelease["entry"],
            | "compilerHttpDatasets"
            | "runnerSdkHttpDatasets"
            | "compilerVersion"
            | "runnerSdkVersion"
            | "compilerConnectedDatasets"
            | "runnerSdkConnectedDatasets"
        >;
        /**
         * The Mac self-check opens the platform branch only after the complete standalone inventory grants the native
         * capability and the real observer probe of the fixed release Node succeeds; an ordinary engine version field,
         * a hand-made object, and a source token cannot separately change the existing OS rejection behavior.
         * This capability does not mean installed signature, cookie, or production keychain acceptance has passed, and
         * returning it still requires the real browser and all subsequent checks to pass.
         */
        runtime?: RuntimeDistribution;
        darwinSource?: DarwinSourceCapability;
    } = {},
): Promise<DoctorResult> {
    browserMode(options.browserMode);
    const checks: DoctorResult["checks"] = [];
    let browserVersion: string | undefined;
    const os = platform();
    const architecture = arch();
    let installedMac = false;
    if (os === "darwin" && options.runtime && options.darwinSource) {
        verifiedNativeAddon(options.runtime);
        const state = requireDarwinSource(options.darwinSource);
        installedMac =
            state.browserExecutable === options.runtime.browserExecutable &&
            state.nodeExecutable === options.runtime.execution.runnerExecutable &&
            options.executablePath === options.runtime.browserExecutable;
    }
    const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
    check("Node", isIndependentNode24(process.versions), process.versions.node);
    const host = doctorPlatform(os, architecture, installedMac);
    check("OS / architecture", host !== undefined, `${os} / ${architecture}`);
    const require = createRequire(import.meta.url);
    let engineVersion = "";
    for (const name of ["@veriq/compiler", "@veriq/runner-sdk"])
        try {
            let version: string;
            if (options.distribution) {
                version =
                    name === "@veriq/compiler"
                        ? options.distribution.compilerVersion
                        : options.distribution.runnerSdkVersion;
            } else {
                const entry = require.resolve(name);
                const manifest = JSON.parse(await readFile(resolve(dirname(entry), "../package.json"), "utf8")) as {
                    version: string;
                };
                version = manifest.version;
            }
            check(name, version === "0.1.0", version + (options.distribution ? " (verified distribution)" : ""));
            engineVersion = version;
        } catch {
            check(name, false, "Package unavailable");
        }
    const executablePath = options.executablePath ?? chromium.executablePath();
    try {
        await access(executablePath, constants.X_OK);
        check("browser executable", true, "Chromium executable found");
    } catch {
        check("browser executable", false, "Chromium executable unavailable");
    }
    try {
        const probe = await browserReadiness({
            executablePath,
            ...(options.browserMode ? { browserMode: options.browserMode } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.runtime ? { runnerExecutable: options.runtime.execution.runnerExecutable } : {}),
        });
        const matchesVersion = options.expectedBrowserVersion
            ? probe.version === options.expectedBrowserVersion
            : !options.browserVersionPolicy || chromiumVersionAllowed(probe.version, options.browserVersionPolicy);
        if (options.expectedBrowserVersion || options.browserVersionPolicy)
            check("browser version", matchesVersion, probe.version);
        if (matchesVersion && probe.rendered) browserVersion = probe.version;
        check(
            "browser launch",
            probe.rendered,
            probe.rendered ? "Sandboxed Chromium rendered and responded to a click" : "Browser interaction failed",
        );
    } catch {
        check(
            "browser launch",
            false,
            options.signal?.aborted ? "Cancelled" : "Sandboxed Chromium launch/render failed",
        );
    }
    if (options.server) {
        try {
            const origin = controlOrigin(options.server);
            const response = await diagnosticFetch(fetch, "runtime.health_live", origin + "/api/v1/health/live", {
                redirect: "error",
                signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(options.signal ? [options.signal] : [])]),
            });
            await response.body?.cancel();
            check(
                "control network",
                response.ok,
                response.ok ? "Control endpoint reachable" : `HTTP ${response.status}`,
            );
        } catch {
            check("control network", false, "Control endpoint unreachable or invalid");
        }
    }
    const ok = checks.every((c) => c.ok);
    return {
        ok,
        checks,
        ...(browserVersion ? { browserVersion } : {}),
        ...(ok && host
            ? {
                  capabilities: {
                      engineVersion,
                      ...(options.distribution?.compilerHttpDatasets === "1.0" &&
                      options.distribution.runnerSdkHttpDatasets === "1.0" &&
                      options.distribution.compilerConnectedDatasets === "2.0" &&
                      options.distribution.runnerSdkConnectedDatasets === "2.0"
                          ? { httpDatasets: "1.0" as const }
                          : {}),
                      ...(options.distribution?.compilerConnectedDatasets === "2.0" &&
                      options.distribution.runnerSdkConnectedDatasets === "2.0"
                          ? { connectedDatasets: "2.0" as const }
                          : {}),
                      ...host,
                      browsers: ["chromium" as const],
                      jobKinds: ["TEST" as const, "VALIDATE" as const, "CLEANUP" as const],
                  },
              }
            : {}),
    };
}
