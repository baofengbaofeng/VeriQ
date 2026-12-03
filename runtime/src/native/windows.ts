/**
 * The Windows native module is lazily loaded only in the real Windows branch, and Linux's existing process and socket
 * paths do not touch this dependency; the interface describes only bounded private transport, ACL, and identity
 * operations and does not provide business scripts with arbitrary system calls or raw handles.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { basename } from "node:path";
import { verifiedNativeAddon } from "../distribution/native-capability.ts";
import type { RuntimeDistribution } from "../distribution/runtime.ts";

/**
 * Native process identity stores the complete FILETIME and SID as strings, avoiding JavaScript number precision loss
 * breaking PID-reuse judgment; running comes from an opened kernel process handle rather than an image name or system
 * process list guess.
 */
export interface WindowsIdentity {
    sid: string;
    startTime: string;
    running: boolean;
}
/**
 * The pipe server holds the actual listening and connection handles, and the native thread has ended when close
 * returns; the request callback accepts only one bounded UTF8 frame and one response function, and business
 * authorization is still handled by the existing nonce and bounded TypeScript dispatch handlers.
 */
export interface WindowsNative {
    sid: string;
    PrivatePipeServer: new (
        path: string,
        receive: (frame: string, reply: (frame: string) => void) => void,
    ) => { close(): void };
    request(path: string, frame: string): Promise<string>;
    identity(pid: number): WindowsIdentity | null;
    /**
     * The stop request provides the exact identities of the guardian and the worker process together, and the native
     * layer holds both handles and sends only after matching the same private event; an exited worker process can still
     * have its identity retained by the guardian handle, and another Attempt's nonce must not be concatenated with an
     * independent real PID to form authority.
     */
    signalStop(
        nonce: string,
        guardianPid: number,
        guardianStartTime: string,
        workerPid: number,
        workerStartTime: string,
    ): void;
    privatePath(path: string, createDirectory: boolean): void;
    /**
     * SQLite allows only two fixed uses, the online claim journal and the offline local report, and the real ancestor
     * chain does not share deletion and is kept until after the database is explicitly closed; validate checks the
     * current SID, no-reparse, and single-link identity of the body and three auxiliary files, and does not provide
     * ordinary configuration read/write or a directory flush promise.
     */
    openPrivateSqliteDirectory(
        directory: string,
        filename: "veriq-online.sqlite" | "veriq.sqlite",
        create?: boolean,
    ): {
        validate(): void;
        close(): void;
    };
    writePrivate(path: string, content: string): void;
    /**
     * Private read holds the same file handle in the native layer until ACL, reparse, and size checks complete and only
     * then returns bounded bytes; the caller does not check the string path first and then read through another file
     * descriptor, so configuration content cannot be diverted by replacing an intermediate path.
     */
    readPrivateFile(path: string, limit: number): Buffer;
    /**
     * Atomic update creates a temporary member under the verified parent handle and commits it, and first registration
     * may explicitly forbid overwrite; flush uncertainty after commit is thrown as is, without executing the callback,
     * automatically retrying, or falling back to ordinary Node file writes, and the default still keeps the existing
     * replace behavior.
     */
    replacePrivate(directory: string, name: string, temporary: string, content: string, createOnly?: boolean): void;
    /**
     * Retirement targets only bounded regular private members and completes on the natively held parent chain and file
     * handle, and an unknown permission or reparse error continues to be thrown; success means the delete marker and
     * handle release are complete, not that the storage medium is erased or the directory is durably persisted against
     * power loss.
     */
    removePrivate(path: string): void;
    /**
     * Cookie check or retirement handles only the fixed VeriQ partition database and its logs, and returns the
     * existence fact only after strictly validating the parent chain and the same real handle; the
     * sixty-four-megabyte metadata limit does not expand configuration or vault read capacity, and a successful
     * deletion does not mean physical erasure.
     */
    privateCookieFile(path: string, retire: boolean): boolean;
    /**
     * Evidence retirement only verifies and deletes the same regular file under the fixed offline/work/Attempt/evidence
     * or the exact report display file, with size and SHA256 verified natively in a stream; cache inventory retirement
     * isolates the dedicated UUID namespace before changing read-only attributes, and an unknown member or close
     * failure keeps the error without expanding credential read capability.
     */
    retirePrivateEvidence(path: string, file: { path: string; sizeBytes: number; sha256: string }): void;
    /**
     * The bounded inventory must be produced by host trust verification and the local SQLite must have committed the
     * retirement intent; natively only bundles/UUID isolation to the corresponding retirement name and manifest member
     * deletion are allowed; at most four thousand ninety-eight files and one hundred twenty-eight MiB per run, and it
     * cannot delete the engine, credentials, or unknown source directories.
     */
    retirePrivateInventory(
        directory: string,
        original: string,
        retiring: string,
        files: { path: string; sizeBytes: number; sha256: string }[],
    ): void;
    /**
     * The vault-specific entry accepts only the manifest, journal, and random record names under the fixed vault
     * directory, with capacity limited to two megabytes to accommodate the authentication envelope; general private
     * configuration keeps the original quota, and the three operations continue to use the native same-handle owner and
     * parent-chain validation.
     */
    readVaultFile(path: string): Buffer;
    /**
     * Vault replacement is limited to fixed directory members and a two-megabyte body, and completes the flush and
     * atomic publication using the same parent directory and source file handle; an error after commit still means an
     * uncertain result, and the caller must read the recovery journal rather than replay the business update or fall
     * back to an ordinary path write.
     */
    replaceVaultFile(directory: string, name: string, temporary: string, content: string): void;
    /**
     * Vault retirement deletes only bounded regular members owned by the current user, and validation is still
     * completed by the already held parent chain and actual file handle; success does not mean physical erasure, an
     * unknown delete or close error must propagate, and an access denial cannot be classified as non-existence to
     * continue cleaning other purposes.
     */
    removeVaultFile(path: string): void;
    takePipeDiagnostics(): Array<{ phase: string; code: string; win32: number; checks: number }>;
}
let loaded: WindowsNative | undefined;
let loadedPath: string | undefined;
let installedPath: string | undefined;
/**
 * The installation host can bind only the native capability issued by the complete inventory resolver, and a previously
 * loaded development module or another release cannot be silently replaced; binding immediately uses the standard Node
 * loader to check the real module, and on failure it does not continue reading private profiles or fall back to another
 * code location.
 */
export function bindWindowsDistribution(distribution: RuntimeDistribution): void {
    const path = verifiedNativeAddon(distribution);
    if ((loadedPath && loadedPath !== path) || (installedPath && installedPath !== path))
        throw new Error("WINDOWS_NATIVE_BINDING_CHANGED");
    installedPath = path;
    windowsNative();
}
/**
 * The build-time Node-API module enters the host through the standard Node loader, and the installation role must first
 * bind the verified inventory capability; ordinary development Node keeps the explicit source layout, and an installed
 * role missing the capability does not search global modules, configuration paths, or a development copy.
 */
export function windowsNative(): WindowsNative {
    if (process.platform !== "win32") throw new Error("WINDOWS_NATIVE_PLATFORM_REQUIRED");
    if (!installedPath && /^veriq_(agent|cli|runner)(?:\.exe)?$/i.test(basename(process.execPath)))
        throw new Error("WINDOWS_NATIVE_DISTRIBUTION_REQUIRED");
    const path = installedPath ?? fileURLToPath(new URL("../../build/Release/veriq_native.node", import.meta.url));
    if (!loaded) {
        loaded = createRequire(import.meta.url)(path) as WindowsNative;
        loadedPath = path;
    }
    return loaded;
}
