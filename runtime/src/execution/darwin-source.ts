/**
 * Darwin's controlled host capability is issued only after the native file entry, the fixed standalone Node24, and the
 * specific observer self-check all pass, and the private WeakMap stores the actual capability rather than a copyable
 * configuration declaration; the source and installed factories each keep their own inventory, role, and host admission
 * conditions.
 */
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { chromium } from "playwright-core";
import { darwinNative, type DarwinNative } from "../native/darwin.ts";
import { isIndependentNode24 } from "../distribution/node-version.ts";
import { runControlledChildCapability } from "./controlled-child-capability.ts";
import type { ObserverBinding } from "./controlled-child-protocol.mjs";
import { join } from "node:path";
import { verifiedNativeAddon } from "../distribution/native-capability.ts";
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { bindDarwinDistribution } from "../native/darwin.ts";

declare const brand: unique symbol;

/**
 * This type can express only the current host object registered with this module's private brand, and an external
 * assertion, structural clone, or JSON deserialization will not establish WeakMap ownership; the execution supervisor
 * must still check through the real capability each time and cannot judge trust from a compile-invisible field alone.
 */
export interface DarwinSourceCapability {
    readonly [brand]: true;
}

/**
 * The trusted source host provides only the temporary root already B-verified, and the browser is fixed to the public
 * executablePath of the currently pinned Playwright; a test may shorten a single stop deadline but not exceed the
 * formal
 * thirty seconds, and a business Job, DSL, and renderer do not participate in constructing this non-serializable
 * capability.
 */
export interface DarwinSourceOptions {
    temporaryDirectory: string;
    stopTimeoutMs?: number;
}

/**
 * The prepare callback receives only the dual binding, fixed target descriptor, and in-memory endpoint, and publish
 * runs
 * a bounded publication in the B work directory held by the parent; the interface has no file or directory close
 * capability, so the callback cannot move actual journal ownership by obtaining an integer or closing a host object.
 */
export interface DarwinLaunchContext {
    readonly commandBinding: Readonly<ObserverBinding>;
    readonly cliBinding: Readonly<ObserverBinding>;
    readonly controlled: Readonly<{
        commandBinding: Readonly<ObserverBinding>;
        cliBinding: Readonly<ObserverBinding>;
        commandJournalFd: 5;
        cliJournalFd: 4;
    }>;
    readonly wsEndpoint?: string;
    publish(name: "invocation.json" | "playwright.config.mjs", bytes: Buffer): void;
}

/**
 * The launch arguments come from the trusted call chain of the source host, and a positive security generation reuses
 * the existing fence without creating a local counter; prepare is an in-memory function seam for configuration writes
 * and cannot be restored from serializable task fields or let business input choose an executable plugin or journal
 * path.
 */
export interface DarwinControlledLaunch {
    kind: "TEST" | "VALIDATE" | "CLEANUP";
    ownerGeneration: number;
    /**
     * Visible mode accepts only the actual boolean passed by the host, and the download directory can only point to the
     * fixed downloads subdirectory inside this run's private work directory; these two bounded fields do not open
     * arbitrary browser arguments, executable paths, or LaunchOptions from the Job.
     */
    headless?: boolean;
    downloadsPath?: string;
    protectedTemporaryName?: string;
    prepare(context: DarwinLaunchContext): void | Promise<void>;
}

/**
 * The actual capability state and the empty public token are stored separately, and the native entry, fixed Chrome, and
 * deadline are lent to the actual owner only after brand verification; an installation identity other than an ordinary
 * source host gains no startup or production-ready claim from the existence of this type definition.
 */
export interface DarwinSourceState {
    readonly native: DarwinNative;
    readonly browserExecutable: string;
    readonly temporaryDirectory: string;
    readonly stopTimeoutMs: number;
    /**
     * The execution Node is fixed to the release role used by the real probe when the capability was issued, and the
     * Electron main process cannot substitute its own embedded Node; the source capability still fixes the current
     * standalone Node path and does not allow a business command to change this identity.
     */
    readonly nodeExecutable: string;
}
const capabilities = new WeakMap<object, DarwinSourceState>();
const installedCapabilities = new WeakSet<object>();

/**
 * The factory first checks the standalone stable Node24 on the real Darwin current process, then completes the actual
 * child-object probe through the original B loader and a private temporary directory; the browser only checks that the
 * fixed public inventory path is executable and does not derive Chrome early during capability issuance or promote the
 * probe result to full product ready.
 */
export async function createDarwinSource(options: DarwinSourceOptions): Promise<DarwinSourceCapability> {
    if (process.platform !== "darwin" || !isIndependentNode24(process.versions))
        throw new Error("DARWIN_SOURCE_NODE24_REQUIRED");
    const stopTimeoutMs = options.stopTimeoutMs ?? 30000;
    if (!Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs < 100 || stopTimeoutMs > 30000)
        throw new Error("DARWIN_SOURCE_DEADLINE_INVALID");
    const native = darwinNative();
    const directory = native.openPrivateDirectory(options.temporaryDirectory, false);
    directory.close();
    const browserExecutable = chromium.executablePath();
    await access(browserExecutable, constants.X_OK);
    const probe = await runControlledChildCapability({
        nodeExecutable: process.execPath,
        temporaryDirectory: options.temporaryDirectory,
    });
    if (!probe.supported || probe.nodeVersion !== process.version)
        throw new Error("DARWIN_SOURCE_OBSERVER_UNSUPPORTED");
    const capability = Object.freeze({}) as DarwinSourceCapability;
    capabilities.set(
        capability,
        Object.freeze({
            native,
            browserExecutable,
            temporaryDirectory: options.temporaryDirectory,
            stopTimeoutMs,
            nodeExecutable: process.execPath,
        }),
    );
    return capability;
}

/**
 * The installation host can obtain native capability only from the original object of the complete Mac inventory
 * resolver, and the actual probe uses the independent Runner Node and fixed observer from the same inventory; the
 * Electron main process is therefore still not treated as Node24, and the execution path, browser, and version all come
 * from the immutable verified release.
 * This function runs a bounded observer probe at the real runtime stage and is not called at the source delivery stage,
 * and no probe result grants arbitrary descendant cleanup or product ready.
 * The private temporary directory is first checked by the native same-handle policy, and failure does not fall back to
 * ordinary path creation or an already developed module.
 */
export async function createDarwinDistribution(
    distribution: RuntimeDistribution,
    options: DarwinSourceOptions,
): Promise<DarwinSourceCapability> {
    const temporaryDirectory = options.temporaryDirectory;
    if (process.platform !== "darwin" || (!process.versions.electron && !isIndependentNode24(process.versions)))
        throw new Error("DARWIN_INSTALLED_HOST_REQUIRED");
    verifiedNativeAddon(distribution);
    bindDarwinDistribution(distribution);
    const stopTimeoutMs = options.stopTimeoutMs ?? 30000;
    if (!Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs < 100 || stopTimeoutMs > 30000)
        throw new Error("DARWIN_SOURCE_DEADLINE_INVALID");
    const native = darwinNative();
    native.openPrivateDirectory(temporaryDirectory, false).close();
    const nodeExecutable = distribution.execution.runnerExecutable;
    await access(distribution.browserExecutable, constants.X_OK);
    const probe = await runControlledChildCapability({
        nodeExecutable,
        temporaryDirectory,
        preloadPath: join(distribution.root, "execution/controlled-child-preload.mjs"),
    });
    if (!probe.supported || probe.nodeVersion !== `v${distribution.nodeVersion}`)
        throw new Error("DARWIN_INSTALLED_OBSERVER_UNSUPPORTED");
    const capability = Object.freeze({}) as DarwinSourceCapability;
    capabilities.set(
        capability,
        Object.freeze({
            native,
            browserExecutable: distribution.browserExecutable,
            temporaryDirectory,
            stopTimeoutMs,
            nodeExecutable,
        }),
    );
    installedCapabilities.add(capability);
    return capability;
}

/**
 * Capability consumption accepts only an original object issued by the same module instance and still recognized by the
 * private WeakMap, and cannot trust shape, symbol fields, frozen state, or a support boolean; the returned borrowed
 * state
 * is for the actual owner to construct, and business configuration and recovery history must not fabricate capability
 * through this interface.
 */
export function requireDarwinSource(value: unknown): DarwinSourceState {
    const state = value && typeof value === "object" ? capabilities.get(value) : undefined;
    if (
        !state ||
        process.platform !== "darwin" ||
        (!isIndependentNode24(process.versions) &&
            !(process.versions.electron && installedCapabilities.has(value as object)))
    )
        throw new Error("DARWIN_SOURCE_CAPABILITY_REQUIRED");
    return state;
}
