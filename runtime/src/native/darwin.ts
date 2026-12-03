/**
 * The Darwin private file adapter loads this architecture's module only from the fixed artifact of an ordinary
 * development Node or the installation path granted by the strict Mac inventory, and an official role without inventory
 * capability still fails closed; the module does not search global paths, does not fall back to a Windows addon, and
 * does not by itself authorize execution or doctor.
 * All APIs complete bounded native operations synchronously, and the business-purpose allowlist and smaller read quota
 * stay with the caller.
 * The File object owns the fd lifecycle, and an integer borrow cannot be used to construct a new authorization object.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { basename } from "node:path";
import { verifiedNativeAddon } from "../distribution/native-capability.ts";
import type { RuntimeDistribution } from "../distribution/runtime.ts";

/**
 * The ordinary private file object comes only from exclusive creation in the current directory and holds the original
 * inode; the fd is lent only to the owning CLI's explicit stdio mapping; the caller must keep the object alive until
 * the actual CLI exits and the final log verification completes, then close it explicitly, and cannot keep only the
 * integer. read does not move the shared file offset and still verifies the actual file owner, mode, single link, and
 * bounded length. close is idempotent and also no longer owns the original descriptor after an error, so closing a
 * number cannot be retried automatically.
 */
export interface DarwinPrivateFile {
    readonly fd: number;
    read(limit: number): Buffer;
    close(): void;
}

/**
 * Bounded enumeration returns the complete observed bounded names and an independent overflow marker, and an
 * unrecognized member cannot be filtered into a safe empty directory; each call uses an independent native cursor and
 * rejects
 * non-regular or non-private entries with metadata checks that do not follow links. A limit of zero still observes the
 * first item, so empty is not misled by an empty returned array. The official caller continues to apply its own purpose
 * syntax and scan count limit to these names.
 */
export interface DarwinPrivateEntries {
    names: string[];
    overflow: boolean;
}

/**
 * The directory session holds the real directory descriptor opened level by level without links from the root, and a
 * path rename does not change the anchor of subsequent member operations; replace separately receives the existing
 * member quota, and the new body is always additionally limited by the native two-megabyte cap and does not widen
 * smaller configurations such as local-secrets. createExclusive delivers the owner only after the file and
 * parent-directory
 * flush succeed, and a duplicate name is not overwritten. A necessary flush or close failure after remove/replace
 * publication returns COMMIT_UNCONFIRMED, and the business layer keeps the recovery semantics. close closes only the
 * directory itself, and a delivered File continues to be owned by its independent owner.
 */
export interface DarwinPrivateDirectory {
    read(name: string, limit: number): Buffer;
    entries(limit: number, after?: string): DarwinPrivateEntries;
    archiveAttempt(root: string, name: string): void;
    createExclusive(name: string): DarwinPrivateFile;
    replace(name: string, temporary: string, bytes: Buffer, existingLimit: number): void;
    remove(name: string, limit: number): void;
    close(): void;
}

/**
 * The native entry allows only an absolute path and an explicit create boolean, and directory-chain validation and the
 * final owner/seven-hundred mode are enforced on the actual descriptor; a read-only open does not create, does not
 * realpath, and does not fix permissions, and any rejection other than absence cannot be interpreted as having no
 * history. This interface only provides file capability and does not issue installation release capability or process
 * stop proof. The public function type constrains official consumers and independent tests and does not expose the raw
 * directory fd to the caller.
 */
export interface DarwinNative {
    openPrivateDirectory(path: string, create: boolean): DarwinPrivateDirectory;
    /**
     * The cookie metadata entry accepts only the four exact members of Partitions/veriq-host and its Network
     * subdirectory, and the sixty-four-megabyte quota does not expand ordinary reads; a flush or close failure after
     * retirement keeps COMMIT_UNCONFIRMED, and returning absence does not prove a prior persistent commit or physical
     * erasure. false only checks actual metadata, true retires verified members, and neither reads the body or delivers
     * the raw descriptor.
     */
    privateCookieFile(path: string, retire: boolean): boolean;
    /**
     * Evidence retirement only verifies and deletes the same regular file under the fixed
     * offline/work/Attempt/evidence, and its size and SHA256 are verified natively in a stream; cache inventory
     * retirement isolates the dedicated UUID namespace before changing read-only attributes, and an unknown member or
     * close failure keeps the error without expanding credential read capability.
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
}
let loaded: DarwinNative | undefined;
let installedPath: string | undefined;
let loadedPath: string | undefined;

/**
 * The installation role and the Electron main process can bind only the bounded native capability issued by the
 * complete Mac inventory resolver, and an existing development module or a module from a different release cannot be
 * silently replaced; the standard loader still actually checks MachO and NodeAPI, and on failure it does not look for a
 * replacement module or read private business files.
 * The host should first check its own application identity and signature, then pass the release object verified against
 * independent expectations to this function.
 */
export function bindDarwinDistribution(distribution: RuntimeDistribution): void {
    if (process.platform !== "darwin") throw new Error("DARWIN_NATIVE_PLATFORM_REQUIRED");
    const path = verifiedNativeAddon(distribution);
    if ((installedPath && installedPath !== path) || (loadedPath && loadedPath !== path))
        throw new Error("DARWIN_NATIVE_BINDING_CHANGED");
    installedPath = path;
    darwinNative();
}

/**
 * Development loading accepts only an ordinary Node host and the Darwin artifact location adjacent to the fixed source,
 * while the installation role uses an independent path bound to the original inventory object in the same process; the
 * veriq role or another host such as Electron is explicitly rejected when it lacks trusted capability, and a
 * development copy cannot be read to impersonate installed acceptance.
 * The Darwin artifact uses an independent directory and name, avoiding overwriting the existing Windows inventory
 * identity. The Node standard loader verifies the actual Mach-O/ABI, and a load failure propagates as is without
 * seeking an alternative path. The cache is written only after a real successful load, and a missing module is not
 * turned into
 * empty capability or a file path fallback.
 */
export function darwinNative(): DarwinNative {
    if (process.platform !== "darwin") throw new Error("DARWIN_NATIVE_PLATFORM_REQUIRED");
    if (!installedPath && basename(process.execPath) !== "node") throw new Error("DARWIN_NATIVE_DISTRIBUTION_REQUIRED");
    if (!loaded) {
        const path =
            installedPath ?? fileURLToPath(new URL("../../build/darwin/veriq_private_files.node", import.meta.url));
        loaded = createRequire(import.meta.url)(path) as DarwinNative;
        loadedPath = path;
    }
    return loaded;
}
