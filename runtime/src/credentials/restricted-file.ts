/**
 * A managed headless Linux service may explicitly select the private-file key mode, but this mode provides no
 * encryption-at-rest protection and cannot be enabled automatically by a desktop or vault failure; the backend operates
 * on this product's bounded key members only after verifying the specified service UID, the real persistent mount, and
 * the private directory, and does not grant control-plane trust.
 */
import { requirePresent } from "@veriq/contracts/required";
import { open, lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { observeRestrictedOperation, type RestrictedFileResult } from "./restricted-operation.ts";
import { VaultFiles } from "./files.ts";
import type { VaultKeyBackend, VaultKeyScope, VaultBackendFailure, VaultMutationResult } from "./backend.ts";
import type { CredentialOptions } from "./profile.ts";

/**
 * The file-mode policy is explicitly constructed by the trusted service startup entry and must independently confirm
 * the dedicated runtime user and the property that no encryption at rest is provided; the volume and profile can only
 * be absolute data paths and cannot specify an executable, and the system administrator still remains responsible for
 * the account's exclusivity and the actual persistent operation of the external volume.
 */
export type ManagedFilePolicy = {
    mode: "restricted-file";
    managedHeadless: boolean;
    serviceUid: number;
    persistentVolume: string;
    profileDirectory: string;
    acknowledgeUnencryptedStorage: boolean;
};
type Mount = { id: string; device: string; root: string; type: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fail(code: string): never {
    throw new Error(`RESTRICTED_FILE_${code}`);
}
function context(policy: ManagedFilePolicy) {
    if (process.platform !== "linux") throw new Error("VAULT_PLATFORM_UNSUPPORTED");
    if (
        policy?.mode !== "restricted-file" ||
        policy.managedHeadless !== true ||
        policy.acknowledgeUnencryptedStorage !== true ||
        !Number.isSafeInteger(policy.serviceUid) ||
        policy.serviceUid <= 0 ||
        requirePresent(process.getuid)() !== policy.serviceUid ||
        requirePresent(process.geteuid)() !== policy.serviceUid ||
        requirePresent(process.getgid)() !== requirePresent(process.getegid)() ||
        process.versions.electron ||
        process.env.DISPLAY ||
        process.env.WAYLAND_DISPLAY ||
        typeof policy.persistentVolume !== "string" ||
        !isAbsolute(policy.persistentVolume) ||
        typeof policy.profileDirectory !== "string" ||
        !isAbsolute(policy.profileDirectory) ||
        policy.persistentVolume.includes("\0") ||
        policy.profileDirectory.includes("\0")
    )
        fail("CONTEXT_REQUIRED");
    const volume = resolve(policy.persistentVolume),
        profile = resolve(policy.profileDirectory),
        child = relative(volume, profile);
    if (volume !== policy.persistentVolume || profile !== policy.profileDirectory) fail("CONTEXT_REQUIRED");
    if (volume === "/" || child === ".." || child.startsWith("../") || isAbsolute(child))
        fail("PERSISTENT_VOLUME_REQUIRED");
}
function unescapeMount(value: string): string {
    if (/\\(?!040|011|012|134)/.test(value)) fail("PERSISTENT_VOLUME_REQUIRED");
    return value.replace(/\\(040|011|012|134)/g, (_all, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}
/**
 * The mount observation reads only the fixed proc file of the current namespace and completes under a one-megabyte
 * limit without trusting the zero-length stat of a pseudo-file; the selected volume must be exactly one writable
 * non-memory mount point, and an ordinary directory, container writable layer, duplicated overlay, or root volume
 * cannot pass as an independent persistent volume.
 */
async function mountedVolume(volume: string): Promise<Mount> {
    const handle = await open("/proc/self/mountinfo", "r");
    const bytes = Buffer.alloc(1024 * 1024 + 1);
    let used = 0;
    try {
        while (used < bytes.length) {
            const result = await handle.read(bytes, used, bytes.length - used, null);
            if (!result.bytesRead) break;
            used += result.bytesRead;
        }
    } finally {
        await handle.close();
    }
    if (used > 1024 * 1024) fail("PERSISTENT_VOLUME_REQUIRED");
    const matches: Mount[] = [];
    for (const line of new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)).trim().split("\n")) {
        const fields = line.split(" "),
            separator = fields.indexOf("-");
        if (fields.length < 10 || separator < 6 || !fields[separator + 1]) fail("PERSISTENT_VOLUME_REQUIRED");
        if (unescapeMount(requirePresent(fields[4])) !== volume) continue;
        const type = requirePresent(fields[separator + 1]);
        if (
            !requirePresent(fields[5]).split(",").includes("rw") ||
            ["tmpfs", "ramfs", "overlay", "proc", "sysfs", "devtmpfs", "squashfs"].includes(type)
        )
            fail("PERSISTENT_VOLUME_REQUIRED");
        matches.push({
            id: requirePresent(fields[0]),
            device: requirePresent(fields[2]),
            root: requirePresent(fields[3]),
            type,
        });
    }
    if (matches.length !== 1) fail("PERSISTENT_VOLUME_REQUIRED");
    return requirePresent(matches[0]);
}
async function verify(policy: ManagedFilePolicy, expected?: Mount): Promise<Mount> {
    context(policy);
    const mount = await mountedVolume(resolve(policy.persistentVolume));
    if (expected && JSON.stringify(mount) !== JSON.stringify(expected)) fail("PERSISTENT_VOLUME_CHANGED");
    const volume = await lstat(policy.persistentVolume);
    if (
        !volume.isDirectory() ||
        volume.isSymbolicLink() ||
        volume.uid !== policy.serviceUid ||
        (volume.mode & 0o777) !== 0o700
    )
        fail("DIRECTORY_NOT_PRIVATE");
    const files = await VaultFiles.acquire(policy.persistentVolume);
    await files.close();
    return mount;
}
function name(scope: VaultKeyScope): string {
    if (
        !scope ||
        Object.keys(scope).sort().join() !== "keyVersion,profileId" ||
        typeof scope.profileId !== "string" ||
        typeof scope.keyVersion !== "string" ||
        !UUID.test(scope.profileId) ||
        !UUID.test(scope.keyVersion)
    )
        fail("SCOPE_INVALID");
    return `raw-key-${scope.profileId}-${scope.keyVersion}.json`;
}
function key(wire: string, scope: VaultKeyScope): Buffer {
    const value = JSON.parse(wire);
    if (
        !value ||
        Object.keys(value).sort().join() !== "key,keyVersion,profileId,version" ||
        value.version !== 1 ||
        value.profileId !== scope.profileId ||
        value.keyVersion !== scope.keyVersion ||
        typeof value.key !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(value.key)
    )
        fail("KEY_INVALID");
    const result = Buffer.from(value.key, "base64url");
    if (result.length !== 32 || result.toString("base64url") !== value.key) {
        result.fill(0);
        fail("KEY_INVALID");
    }
    return result;
}
/**
 * The file backend does not obtain an OS vault identity, and the raw random key is kept in a restricted directory on
 * the same volume, so the ciphertext payload reuses only the existing integrity and transaction format; each operation
 * re-checks the real mount and user, reads, writes, and deletes hold the key-directory cooperation lock, and it cannot
 * overwrite an existing exact version or map an uncertain commit to success.
 */
class RestrictedFileBackend implements VaultKeyBackend {
    private readonly directory: string;
    constructor(
        private policy: ManagedFilePolicy,
        private mount: Mount,
    ) {
        this.directory = join(policy.profileDirectory, "restricted-keys");
    }
    private operation(
        signal: AbortSignal,
        run: (files: VaultFiles, markMutation: () => void) => Promise<RestrictedFileResult>,
    ): Promise<RestrictedFileResult> {
        return observeRestrictedOperation(this.directory, signal, async (observed, markMutation) => {
            let files: VaultFiles | undefined, release: (() => Promise<void>) | undefined;
            let result: RestrictedFileResult | undefined;
            let closeError: unknown;
            try {
                await verify(this.policy, this.mount);
                if (observed.aborted) throw new Error("RESTRICTED_FILE_OBSERVATION_ABORTED");
                const existing = await lstat(this.directory);
                if (!existing.isDirectory() || existing.isSymbolicLink()) fail("DIRECTORY_NOT_PRIVATE");
                files = await VaultFiles.acquire(this.directory);
                release = await lockfile.lock(this.directory, { realpath: false, retries: 0 });
                if (observed.aborted) throw new Error("RESTRICTED_FILE_OBSERVATION_ABORTED");
                result = await run(files, markMutation);
            } finally {
                try {
                    try {
                        await files?.close();
                    } finally {
                        await release?.();
                    }
                } catch (error) {
                    if (result && "key" in result) result.key.fill(0);
                    closeError = error;
                }
            }
            if (closeError !== undefined) throw closeError;
            return result;
        });
    }
    /**
     * Reads decode only the raw thirty-two-byte key of the specified profile and version and deliver an independent
     * buffer, while malformed content and permission errors remain failures; the raw key of this mode can be read by
     * the legitimate file owner, so no caller may describe it as a system vault or encrypted storage at rest.
     */
    async get(scope: VaultKeyScope, signal: AbortSignal): Promise<{ status: "ok"; key: Buffer } | VaultBackendFailure> {
        let member: string;
        try {
            member = name(scope);
        } catch {
            return { status: "failed" };
        }
        return (await this.operation(signal, async (files) => {
            const wire = await files.read(member);
            return wire === undefined
                ? { status: "missing" as const }
                : { status: "ok" as const, key: key(wire, scope) };
        })) as { status: "ok"; key: Buffer } | VaultBackendFailure;
    }
    /**
     * Writes accept only a new exact version and a fixed-length key, and on finding an existing member under the
     * cooperation lock they reject rather than overwrite; atomic file publication reuses the existing fsync and
     * uncertain-commit handling, and after cancellation it still reports that the commit may have happened, and cannot
     * mask the first write state by generating another random key.
     */
    async set(scope: VaultKeyScope, material: Buffer, signal: AbortSignal): Promise<VaultMutationResult> {
        let member: string;
        try {
            member = name(scope);
        } catch {
            return { status: "failed" };
        }
        if (!Buffer.isBuffer(material) || material.length !== 32) return { status: "failed" };
        const wire = JSON.stringify({
            version: 1,
            profileId: scope.profileId,
            keyVersion: scope.keyVersion,
            key: material.toString("base64url"),
        });
        return this.operation(signal, async (files, markMutation) => {
            if ((await files.read(member)) !== undefined) return { status: "failed" as const };
            markMutation();
            await files.write(member, wire);
            return { status: "ok" as const };
        }) as Promise<VaultMutationResult>;
    }
    /**
     * Deletion verifies only the complete scope of the specified member and the private file format, reporting missing
     * only when not found; the caller's credential retirement journal still owns the original key digest and the actual
     * post-deletion absence confirmation, and this interface alone does not enumerate other profiles, erase the whole
     * directory, or revoke the control-plane device.
     */
    async delete(scope: VaultKeyScope, signal: AbortSignal): Promise<VaultMutationResult> {
        let member: string;
        try {
            member = name(scope);
        } catch {
            return { status: "failed" };
        }
        return this.operation(signal, async (files, markMutation) => {
            const wire = await files.read(member);
            if (wire === undefined) return { status: "missing" as const };
            key(wire, scope).fill(0);
            markMutation();
            await files.remove(member);
            return { status: "ok" as const };
        }) as Promise<VaultMutationResult>;
    }
    /**
     * The probe only proves that the current user, mount identity, and private directory are accessible at this
     * moment, and does not claim the external volume necessarily survives machine destruction; the service deployer
     * must configure the persistence lifecycle separately, and the backend does not search the system vault or choose
     * another writable directory to continue because a probe failed.
     */
    async probe(signal: AbortSignal): Promise<{ status: "ready" } | VaultBackendFailure> {
        return (await this.operation(signal, async () => ({ status: "ready" as const }))) as
            | { status: "ready" }
            | VaultBackendFailure;
    }
}
/**
 * Only an explicit managed headless Linux startup can construct this credential context, and the profile and key
 * directory are created only after all fact checks succeed; the function does not enroll a device or grant MANAGED
 * trust, cannot be called by the desktop vault failure path as an automatic degradation, and the fixed mode declaration
 * must be shown by the caller.
 */
export async function managedFileCredentials(input: ManagedFilePolicy): Promise<CredentialOptions> {
    const policy = Object.freeze({ ...input });
    context(policy);
    let mount: Mount | undefined, failure: Error | undefined;
    const result = await observeRestrictedOperation(
        join(policy.profileDirectory, "restricted-keys"),
        new AbortController().signal,
        async (signal, markMutation) => {
            try {
                mount = await verify(policy);
                for (const directory of [policy.profileDirectory, join(policy.profileDirectory, "restricted-keys")]) {
                    if (signal.aborted) throw new Error("RESTRICTED_FILE_OBSERVATION_ABORTED");
                    markMutation();
                    const files = await VaultFiles.acquire(directory);
                    await files.close();
                }
                return { status: "ready" };
            } catch (error) {
                if (error instanceof Error && /^RESTRICTED_FILE_[A-Z_]+$/.test(error.message)) failure = error;
                throw error;
            }
        },
    );
    if (result.status !== "ready" || !mount)
        throw (
            failure ??
            new Error(
                result.status === "mutation-unconfirmed"
                    ? "RESTRICTED_FILE_CONTEXT_UNCONFIRMED"
                    : "RESTRICTED_FILE_CONTEXT_FAILED",
            )
        );
    return { backend: new RestrictedFileBackend(policy, mount) };
}
