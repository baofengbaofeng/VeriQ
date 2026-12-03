import type { BrowserMode } from "../browser/policy.ts";
import { loadRelease } from "../execution/release.ts";
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { doctor } from "./doctor.ts";

/**
 * CLI、云端与桌面使用同一发行自检流程，必须先完整装载选定引擎才向已有浏览器探测提供组件版本；只有所有实际检查成功才申
 * 报库存 engineVersion，不能把 SDK 包号当成运行发行身份。
 */
export async function diagnoseRelease(options: {
    engineDirectory: string;
    engineVersion: string;
    browserExecutable: string;
    browserMode?: BrowserMode;
    server?: string;
    signal?: AbortSignal;
    /**
     * Mac 发行诊断必须显式借用原始库存对象和真实观察器能力，不能通过版本文本推断可执行平台；该上下文只改变已核安装路径
     * 的自检分支，来源批准及签名安装仍由外层发行任务负责。
     * 其它平台保留既有行为，未提供上下文的 Darwin 仍按旧路径失败关闭。
     */
    runtime?: RuntimeDistribution;
    darwinSource?: import("../execution/darwin-source.ts").DarwinSourceCapability;
}) {
    const release = await loadRelease(options.engineDirectory, options.engineVersion);
    const result = await doctor({
        executablePath: options.browserExecutable,
        ...(options.browserMode ? { browserMode: options.browserMode } : {}),
        ...(options.server ? { server: options.server } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        distribution: release.entry,
        browserVersionPolicy: options.runtime ? "pinned" : "local-patch",
        ...(options.runtime ? { runtime: options.runtime } : {}),
        ...(options.darwinSource ? { darwinSource: options.darwinSource } : {}),
    });
    result.checks.push({
        name: "Production engine inventory",
        ok: true,
        detail: release.entry.engineVersion + " " + release.inventoryHash,
    });
    if (result.capabilities) result.capabilities.engineVersion = release.entry.engineVersion;
    return result;
}
