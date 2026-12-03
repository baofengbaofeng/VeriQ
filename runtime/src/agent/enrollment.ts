/**
 * This file implements device enrollment, token rotation, and configuration persistence: approval-code polling and
 * service-account enrollment share the controlled file storage; tokens never enter URLs or logs (enrollment).
 */

/**
 * Device-level credentials are passed only through controlled request bodies and the private configuration, never
 * entering URLs, cookies, command arguments, or logs; the development and installed hosts share the validation and
 * rotation protocol, and platform differences are limited to local file permissions and the atomic commit
 * implementation.
 */
import { diagnosticFetch } from "../diagnostics/log.ts";
import { chmod, open, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import { privateDirectory, readBoundedFile, removePrivate } from "../host/private-files.ts";
import { randomBytes, randomUUID } from "node:crypto";
import envPaths from "env-paths";
import lockfile from "proper-lockfile";
import { VaultFiles } from "../credentials/files.ts";
import {
    CredentialProfile,
    type CredentialOptions,
    type CredentialTransaction,
    type Rotation,
} from "../credentials/profile.ts";
import { validateSchema, type PlatformComponents } from "@veriq/contracts";
type Schemas = PlatformComponents["schemas"];
/**
 * The public type DeviceConfig stores private configuration fields of a registered device, such as the control Origin,
 * device token, and declared capabilities (DeviceConfig).
 */
export type DeviceConfig = Schemas["DeviceCredentialsDTO"] & { server: string };
/**
 * The public type Capabilities describes the execution capabilities a device declares; it is used only for enrollment
 * and claim matching and does not constitute trust proof (Capabilities).
 */
export type Capabilities = Schemas["RuntimeCapabilitiesV1"];

/**
 * The public function controlOrigin normalizes and validates the control service Origin, rejecting userinfo, abnormal
 * ports, and non-http(s) schemes (controlOrigin).
 */
export function controlOrigin(value: string): string {
    const url = new URL(value);
    if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/" ||
        !["https:", "http:"].includes(url.protocol) ||
        (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
        throw new Error("Use an HTTPS control origin (HTTP is allowed only for local development).");
    return url.origin;
}
/**
 * The public class RuntimeError represents a failed control-plane request, carrying a stable code and an optional HTTP
 * status for the CLI/Agent to map to a user-visible error (RuntimeError).
 */
export class RuntimeError extends Error {
    code: string;
    status: number;
    constructor(
        code: string,
        status: number,
        readonly clientRequestId?: string,
    ) {
        super(`VeriQ request failed: ${code} (${status})`);
        this.code = code;
        this.status = status;
    }
}
/**
 * The public class RuntimeClient wraps control-plane HTTP calls for device enrollment and tokens, enforcing the same
 * origin and omitting cookies (RuntimeClient).
 */
export class RuntimeClient {
    server: string;
    constructor(server: string) {
        this.server = controlOrigin(server);
    }
    async request<T>(path: string, method = "GET", body?: unknown, token?: string, signal?: AbortSignal): Promise<T> {
        if (!path.startsWith("/") || path.startsWith("//") || new URL(path, this.server).origin !== this.server)
            throw new RuntimeError("CONTROL_ORIGIN_MISMATCH", 0);
        let response: Response;
        try {
            response = await diagnosticFetch(fetch, "runtime.control_json", this.server + path, {
                method,
                redirect: "error",
                credentials: "omit",
                signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
                headers: {
                    "Content-Type": "application/json",
                    ...(token ? { Authorization: "Bearer " + token } : {}),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
        } catch {
            throw new RuntimeError(signal?.aborted ? "CANCELLED" : "NETWORK_UNAVAILABLE", 0);
        }
        if (response.status === 204) return undefined as T;
        // Before parsing, a control-plane response is limited to sixty-five thousand five hundred thirty-six actual
        // transport bytes, and proxy and error bodies share the same limit; on reaching the limit the reader is
        // canceled and a fixed error returned, avoiding handing secret responses or infinite input to logs and parsers.
        const reader = response.body?.getReader();
        let size = 0;
        const chunks: Uint8Array[] = [];
        if (reader)
            try {
                while (true) {
                    const next = await reader.read();
                    if (next.done) break;
                    size += next.value.length;
                    if (size > 65536) {
                        await reader.cancel();
                        throw new Error();
                    }
                    chunks.push(next.value);
                }
            } catch {
                throw new RuntimeError("INVALID_RESPONSE", response.status);
            }
        let value: { data?: T; code?: unknown; details?: { clientRequestId?: unknown } };
        try {
            value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
            throw new RuntimeError("INVALID_RESPONSE", response.status);
        }
        if (!response.ok) {
            const code =
                typeof value.code === "string" && /^[A-Z_]{1,80}$/.test(value.code) ? value.code : "REQUEST_FAILED";
            if (
                path === "/api/v1/runtime/jobs/claim" &&
                method === "POST" &&
                response.status === 409 &&
                code === "UNACTIVATED_CLAIM_CLOSED" &&
                typeof value.details?.clientRequestId === "string"
            ) {
                throw new RuntimeError(code, response.status, value.details.clientRequestId);
            }
            throw new RuntimeError(code, response.status);
        }
        if (value.data === undefined) throw new RuntimeError("INVALID_RESPONSE", response.status);
        const schema =
            path.endsWith("/poll") || path.endsWith("/rotate") || path.endsWith("/service")
                ? "DeviceCredentialsDTO"
                : path === "/api/v1/runtime/enrollments"
                  ? "EnrollmentDTO"
                  : path === "/api/v1/runtime/self"
                    ? "RuntimeDTO"
                    : undefined;
        if (schema && validateSchema(schema, value.data).length)
            throw new RuntimeError("INVALID_RESPONSE", response.status);
        return value.data;
    }
    /**
     * The public method begin starts a manual approval enrollment and returns polling material such as deviceCode;
     * secrets never enter the URL, and the exported method is labeled begin.
     */
    begin(name: string, capabilities: Capabilities, signal?: AbortSignal) {
        return this.request<Schemas["EnrollmentDTO"]>(
            "/api/v1/runtime/enrollments",
            "POST",
            { name, location: "CONNECTED_LOCAL", capabilities },
            undefined,
            signal,
        );
    }
    /**
     * The public method inspectDevice queries the current device view with the device token for renewal and diagnostics
     * (inspectDevice) (inspectDevice).
     */
    inspectDevice(token: string, signal?: AbortSignal) {
        return this.request<Schemas["RuntimeDTO"]>("/api/v1/runtime/self", "GET", undefined, token, signal);
    }
    /**
     * The public method poll polls the manual approval result and, on success, retrieves the device token; expiry or
     * rejection maps to a stable error code (poll), describing poll's dedicated behavior in enrollment (poll).
     */
    poll(deviceCode: string, signal?: AbortSignal) {
        return this.request<Schemas["DeviceCredentialsDTO"]>(
            "/api/v1/runtime/enrollments/poll",
            "POST",
            { deviceCode },
            undefined,
            signal,
        );
    }
    /**
     * The public method serviceEnroll enrolls a device directly with a service-account token, skipping the manual
     * approval code while still writing into the same private configuration boundary (serviceEnroll).
     */
    serviceEnroll(
        name: string,
        capabilities: Capabilities,
        token: string,
        sharedWithWorkspace: boolean,
        signal?: AbortSignal,
    ) {
        return this.request<Schemas["DeviceCredentialsDTO"]>(
            "/api/v1/runtime/enrollments/service",
            "POST",
            { name, capabilities, sharedWithWorkspace },
            token,
            signal,
        );
    }
    /**
     * The public method rotate rotates the device token and returns the new credential for DeviceStore to replace
     * atomically; the old token then becomes invalid (rotate) (rotate).
     */
    rotate(token: string, signal?: AbortSignal) {
        return this.request<Schemas["DeviceCredentialsDTO"]>("/api/v1/runtime/token/rotate", "POST", {}, token, signal);
    }
    /**
     * The public method logout unregisters the device token with the control plane; deleting the local configuration
     * is handled by DeviceStore.remove (logout).
     */
    logout(token: string, signal?: AbortSignal) {
        return this.request<Record<string, never>>("/api/v1/runtime/logout", "POST", {}, token, signal);
    }
}

/**
 * The public class DeviceStore persists DeviceConfig through exclusive file seams and supports renewal, stop checks,
 * and rotation-candidate recovery (DeviceStore).
 */
export class DeviceStore {
    directory: string;
    private profile?: CredentialProfile;
    constructor(directory = envPaths("veriq", { suffix: "" }).config, options?: CredentialOptions) {
        this.directory = directory;
        if (options) this.profile = new CredentialProfile(directory, options);
    }
    /**
     * When the user explicitly requests migration, it delegates to the same credential context to obtain stop ownership
     * and verify every legacy use, and the return value contains no secret; a development call without a safe context
     * cannot interpret this request as approval of plaintext mode or automatic selection of another backend.
     */
    async migrateCredentials(): Promise<void> {
        if (!this.profile) throw new Error("VAULT_CONTEXT_REQUIRED");
        await this.profile.migrate();
    }
    /**
     * The overall retirement interface deletes only all secret uses and exact keys in the local credential profile,
     * retaining non-secret completion markers that cannot be rebuilt automatically and the public configuration; it
     * does not call the control platform to revoke the device and is not equivalent to logout or single-use clearing,
     * so the caller must explicitly confirm permanent local retirement.
     */
    async deleteCredentials(): Promise<void> {
        if (!this.profile) throw new Error("VAULT_CONTEXT_REQUIRED");
        await this.profile.deleteCredentials();
    }
    /**
     * When the user explicitly recovers an incomplete initialization, it reuses the system backend and continuous stop
     * ownership and handles only an initial profile with no business ciphertext; a missing active key, residual data, a
     * conflict, or system unavailability is still rejected, and the caller neither obtains keys nor automatically falls
     * back to plaintext.
     */
    async recoverCredentialInitialization(): Promise<void> {
        if (!this.profile) throw new Error("VAULT_CONTEXT_REQUIRED");
        await this.profile.recoverInitialization();
    }
    /**
     * The public method prepare creates the private configuration directory and prepares the device file lock for the
     * Agent to call before startup, and the exported symbol prepare is labeled for retrieval.
     */
    async prepare() {
        if (this.profile) {
            const files = await VaultFiles.acquire(this.directory);
            await files.close();
            return;
        }
        if (process.platform === "win32") {
            await privateDirectory(this.directory);
            return;
        }
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const info = await lstat(this.directory);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe device configuration directory");
        await chmod(this.directory, 0o700);
    }
    /**
     * The public method load reads the local DeviceConfig; when the file is missing or corrupt it fails closed and
     * returns no partial token, and the exported symbol load is labeled.
     */
    async load(): Promise<DeviceConfig> {
        if (this.profile)
            return this.profile.transaction(async (tx) => {
                const value = await tx.device();
                controlOrigin(value.server);
                const { server: _, ...receipt } = value;
                if (validateSchema("DeviceCredentialsDTO", receipt).length)
                    throw new Error("Invalid device configuration");
                return value;
            });
        const file = join(this.directory, "device.json");
        let value: DeviceConfig;
        if (process.platform === "win32") {
            value = JSON.parse((await readBoundedFile(file, 65536, true)).toString("utf8")) as DeviceConfig;
        } else {
            const info = await lstat(file);
            if (!info.isFile() || info.isSymbolicLink() || info.size > 65536 || (info.mode & 0o077) !== 0)
                throw new Error("Unsafe device credential file permissions");
            value = JSON.parse(await readFile(file, "utf8")) as DeviceConfig;
        }
        controlOrigin(value.server);
        const { server: _, ...receipt } = value;
        if (validateSchema("DeviceCredentialsDTO", receipt).length) throw new Error("Invalid device configuration");
        return value;
    }
    /**
     * The public method save writes DeviceConfig atomically, keeps 0600 permissions, and prevents concurrent readers
     * from seeing a half-written state; it is labeled save.
     */
    async save(config: DeviceConfig) {
        if (this.profile) return this.profile.transaction((tx) => tx.saveDevice(config, true));
        await this.prepare();
        const release = await lockfile.lock(this.directory, {
            retries: 0,
            ...(process.platform === "win32" ? { lockfilePath: join(this.directory, ".device.lock") } : {}),
        });
        /**
         * Windows initial enrollment uses exclusive private creation under the parent directory it already holds, and
         * the cooperation lock inside the directory likewise inherits from the private parent; an existing object is
         * not tightened or overwritten, and a native explicit existence error still maps to the original registered
         * state.
         */
        if (process.platform === "win32") {
            try {
                const value = JSON.stringify(config);
                if (Buffer.byteLength(value) > 65536) throw new Error("CONFIGURATION_LIMIT");
                const { windowsNative } = await import("../native/windows.ts");
                windowsNative().replacePrivate(this.directory, "device.json", `.${randomUUID()}.tmp`, value, true);
            } catch (error) {
                if (error instanceof Error && "win32" in error && [80, 183].includes(Number(error.win32)))
                    throw new Error("ALREADY_ENROLLED");
                throw error;
            } finally {
                await release();
            }
            return;
        }
        const temporary = join(this.directory, `.device-${randomUUID()}.json`);
        try {
            try {
                await lstat(join(this.directory, "device.json"));
                throw new Error("ALREADY_ENROLLED");
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
            await writeFile(temporary, JSON.stringify(config), {
                mode: 0o600,
                flag: "wx",
            });
            await rename(temporary, join(this.directory, "device.json"));
        } finally {
            await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
            });
            await release();
        }
    }
    /**
     * The public method renew rotates the device token when needed and saves atomically, recovering an unfinished
     * rotation candidate and preventing dual primary credentials; the exported symbol renew is labeled for retrieval.
     */
    async renew(client: RuntimeClient): Promise<DeviceConfig> {
        if (this.profile) return this.profile.transaction((tx) => this.renewVault(tx, client));
        await this.prepare();
        const release = await lockfile.lock(this.directory, {
            retries: 0,
            ...(process.platform === "win32" ? { lockfilePath: join(this.directory, ".device.lock") } : {}),
        });
        const pendingPath = join(this.directory, "rotation.json");
        const atomic = async (path: string, value: unknown) => {
            if (process.platform === "win32") {
                const bytes = JSON.stringify(value);
                if (Buffer.byteLength(bytes) > 65536) throw new Error("CONFIGURATION_LIMIT");
                const { windowsNative } = await import("../native/windows.ts");
                windowsNative().replacePrivate(dirname(path), basename(path), `.${randomUUID()}.tmp`, bytes);
                return;
            }
            const temporary = join(this.directory, `.renew-${randomUUID()}.json`);
            try {
                await writeFile(temporary, JSON.stringify(value), {
                    mode: 0o600,
                    flag: "wx",
                    flush: true,
                });
                await rename(temporary, path);
                const directory = await open(this.directory, "r");
                try {
                    await directory.sync();
                } finally {
                    await directory.close();
                }
            } finally {
                await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                });
            }
        };
        try {
            const current = await this.load();
            if (current.server !== client.server) throw new Error("DEVICE_PRINCIPAL_CHANGED");
            let pending: {
                previous: DeviceConfig;
                clientRequestId: string;
                replacementToken: string;
            };
            try {
                if (process.platform === "win32") {
                    pending = JSON.parse((await readBoundedFile(pendingPath, 65536, true)).toString("utf8"));
                } else {
                    const info = await lstat(pendingPath);
                    if (!info.isFile() || info.isSymbolicLink() || info.size > 65536 || info.mode & 0o077)
                        throw new Error("UNSAFE_ROTATION_JOURNAL");
                    pending = JSON.parse(await readFile(pendingPath, "utf8"));
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                pending = {
                    previous: current,
                    clientRequestId: randomUUID(),
                    replacementToken: randomBytes(32).toString("base64url"),
                };
                await atomic(pendingPath, pending);
            }
            if (
                pending.previous.server !== current.server ||
                pending.previous.runnerId !== current.runnerId ||
                pending.previous.workspaceId !== current.workspaceId
            )
                throw new Error("DEVICE_PRINCIPAL_CHANGED");
            if (current.deviceToken === pending.replacementToken) {
                await removePrivate(this.directory, "rotation.json");
                return current;
            }
            if (current.deviceToken !== pending.previous.deviceToken) throw new Error("DEVICE_CREDENTIAL_CHANGED");
            const receipt = await client.request<Schemas["DeviceCredentialsDTO"]>(
                "/api/v1/runtime/token/rotate",
                "POST",
                {
                    clientRequestId: pending.clientRequestId,
                    replacementToken: pending.replacementToken,
                },
                current.deviceToken,
            );
            if (
                receipt.runnerId !== current.runnerId ||
                receipt.workspaceId !== current.workspaceId ||
                receipt.deviceToken !== pending.replacementToken
            )
                throw new Error("DEVICE_PRINCIPAL_CHANGED");
            /**
             * The cooperation lock covers the rotation transaction but cannot replace the device identity check before
             * commit; another device generation or a token change must be rejected directly, an old candidate must not
             * overwrite a re-enrolled device, and a server rotation must not be replayed when the commit is uncertain.
             */
            if (JSON.stringify(await this.load()) !== JSON.stringify(current))
                throw new Error("DEVICE_CREDENTIAL_CHANGED");
            const replacement = { ...current, ...receipt };
            await atomic(join(this.directory, "device.json"), replacement);
            await removePrivate(this.directory, "rotation.json");
            return replacement;
        } finally {
            await release();
        }
    }
    /**
     * Encrypted rotation reads the current device and candidate within the same profile transaction lock; the original
     * request is kept after a network failure without generating a replacement secret; the candidate is retired only
     * after the formal device is published, any commit uncertainty is raised directly, and the next explicit recovery
     * judges by the same request and the current generation.
     */
    private async renewVault(tx: CredentialTransaction, client: RuntimeClient): Promise<DeviceConfig> {
        const current = await tx.device();
        controlOrigin(current.server);
        const { server: _, ...oldReceipt } = current;
        if (validateSchema("DeviceCredentialsDTO", oldReceipt).length) throw new Error("Invalid device configuration");
        if (current.server !== client.server) throw new Error("DEVICE_PRINCIPAL_CHANGED");
        let pending: Rotation | undefined = await tx.rotation();
        if (!pending) {
            pending = {
                previous: current,
                clientRequestId: randomUUID(),
                replacementToken: randomBytes(32).toString("base64url"),
            };
            await tx.saveRotation(pending);
        }
        if (
            pending.previous.server !== current.server ||
            pending.previous.runnerId !== current.runnerId ||
            pending.previous.workspaceId !== current.workspaceId
        )
            throw new Error("DEVICE_PRINCIPAL_CHANGED");
        if (current.deviceToken === pending.replacementToken) {
            await tx.removeDevice(true);
            return current;
        }
        if (current.deviceToken !== pending.previous.deviceToken) throw new Error("DEVICE_CREDENTIAL_CHANGED");
        const receipt = await client.request<Schemas["DeviceCredentialsDTO"]>(
            "/api/v1/runtime/token/rotate",
            "POST",
            {
                clientRequestId: pending.clientRequestId,
                replacementToken: pending.replacementToken,
            },
            current.deviceToken,
        );
        if (
            receipt.runnerId !== current.runnerId ||
            receipt.workspaceId !== current.workspaceId ||
            receipt.deviceToken !== pending.replacementToken
        )
            throw new Error("DEVICE_PRINCIPAL_CHANGED");
        if (JSON.stringify(await tx.device()) !== JSON.stringify(current)) throw new Error("DEVICE_CREDENTIAL_CHANGED");
        const replacement = { ...current, ...receipt };
        await tx.saveDevice(replacement, false);
        await tx.removeDevice(true);
        return replacement;
    }
    /**
     * The public method ensureStopped confirms that the local Agent control channel has stopped, avoiding overwriting
     * the configuration while an old process is still alive (ensureStopped).
     */
    async ensureStopped() {
        if (
            await lockfile.check(join(this.directory, "agent-owner")).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return false;
                throw error;
            })
        )
            throw new Error("AGENT_RUNNING_STOP_FIRST");
    }
    /**
     * The public method hasPendingRotation detects whether an unfinished token rotation candidate exists, for the
     * startup recovery path to decide the continuation strategy (hasPendingRotation).
     */
    async hasPendingRotation() {
        if (this.profile) return this.profile.transaction(async (tx) => (await tx.rotation()) !== undefined);
        if (process.platform === "win32") {
            try {
                await readBoundedFile(join(this.directory, "rotation.json"), 65536, true);
                return true;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
                throw error;
            }
        }
        try {
            await lstat(join(this.directory, "rotation.json"));
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }
    /**
     * The public method remove deletes the local device configuration without automatically clearing the offline trust
     * root; only explicit profile removal removes the issuer binding, and the exported symbol remove is labeled for
     * retrieval.
     */
    async remove() {
        if (this.profile) {
            await this.prepare();
            const owner = join(this.directory, "agent-owner");
            const ownerFiles = await VaultFiles.acquire(owner);
            await ownerFiles.close();
            const release = await lockfile.lock(owner, { retries: 0 }).catch(() => {
                throw new Error("AGENT_RUNNING_STOP_FIRST");
            });
            try {
                await this.profile.transaction((tx) => tx.removeDevice());
            } finally {
                await release();
            }
            return;
        }
        await this.prepare();
        const owner = join(this.directory, "agent-owner");
        if (process.platform === "win32") await privateDirectory(owner);
        else await mkdir(owner, { recursive: true, mode: 0o700 });
        let ownerRelease: () => Promise<void>;
        try {
            ownerRelease = await lockfile.lock(owner, { retries: 0 });
        } catch {
            throw new Error("AGENT_RUNNING_STOP_FIRST");
        }
        try {
            const release = await lockfile.lock(this.directory, {
                retries: 0,
                ...(process.platform === "win32" ? { lockfilePath: join(this.directory, ".device.lock") } : {}),
            });
            try {
                /**
                 * Retire the rotation candidate before deleting the formal credential, so crash recovery cannot
                 * resurrect a logged-out profile with the old candidate; an unknown deletion failure continues to be
                 * raised, only an explicit non-existence may be ignored, and the profile lock is released only after
                 * both steps finish.
                 */
                await removePrivate(this.directory, "rotation.json").catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                });
                await removePrivate(this.directory, "device.json");
            } finally {
                await release();
            }
        } finally {
            await ownerRelease();
        }
    }
}
