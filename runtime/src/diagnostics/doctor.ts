/**
 * 本文件对运行环境做真实自检：核对稳定独立 Node24.x、引擎包、Chromium 渲染与可选控制 Origin：结果非信任证明（doctor）。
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
 * 公开接口 DoctorResult 保存逐项检查的 name/ok/detail 与可选 capabilities：ok 只表示探测通过而非授权（DoctorResult）。
 */
export interface DoctorResult {
    ok: boolean;
    checks: { name: string; ok: boolean; detail: string }[];
    capabilities?: Capabilities;
    browserVersion?: string;
}

/**
 * 自检与能力声明共用同一份平台、架构判断。Mac 只有通过发行库存和原生探针后才可申报实际架构。
 */
export function doctorPlatform(os: NodeJS.Platform, architecture: string, installedMac: boolean) {
    if ((os === "linux" || os === "win32") && architecture === "x64") return { os, arch: architecture } as const;
    if (os === "darwin" && installedMac && (architecture === "x64" || architecture === "arm64"))
        return { os, arch: architecture } as const;
    return undefined;
}
/**
 * 公开函数 doctor 实测 Node 版本、引擎/SDK 包与 Chromium 启动渲染：可选探测控制 Origin 连通性（doctor）。返回
 * capabilities 仅供诊断展示。
 */
export async function doctor(
    options: {
        server?: string | undefined;
        browserMode?: BrowserMode;
        executablePath?: string | undefined;
        signal?: AbortSignal | undefined;
        /**
         * 安装发行可要求实际浏览器返回精确版本，不能因为另一个浏览器也能渲染页面就申报钉选执行能力；
         * 此要求只增加身份校验，不改变现有启动参数、沙箱策略或设备信任级别。
         */
        expectedBrowserVersion?: string;
        browserVersionPolicy?: ChromiumVersionPolicy;
        /**
         * 发行上下文只接受调用方已经整体核验库存后提取的组件版本，避免打包后源码包不可解析造成误报；
         * 此字段本身不是签名或哈希证明，未提供时仍使用原有包解析路径及兼容版本检查。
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
         * Mac 自检只有在完整独立库存授予原生能力且固定发行 Node 的真实观察器探针成功后才开放平台分支；普通 engine
         * 版本字段、手工对象和源码 token 都不能单独改变既有 OS 拒绝行为。
         * 此能力不表示已安装签名、Cookie 或生产钥匙串验收，返回能力仍需要真实浏览器与后续全部检查通过。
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
