/**
 * The integration test calls the production credential consumer directly and reads its real private
 * files; the in-memory backend replaces only the system key service that the current host lacks. Real
 * encryption, atomic publication, locking, and recovery are all executed by production code, and
 * assertions cannot rely on fixtures keeping business secrets themselves.
 */
import { requirePresent } from "@veriq/contracts/required";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VaultKeyBackend, VaultKeyScope } from "../src/credentials/backend.ts";
import { SecretStore } from "../src/credentials/store.ts";
import { DeviceStore } from "../src/agent/enrollment.ts";

/**
 * The test backend retains only randomized key copies separated by exact profile and version, and
 * allows the test to impose failure states visible to a real consumer; it never touches business
 * payloads or files, so it cannot replace the tested behavior of production encrypted reads and writes
 * or error propagation.
 */
class MemoryKeys implements VaultKeyBackend {
    keys = new Map<string, Buffer>();
    state: "ok" | "locked" | "unavailable" = "ok";
    writes = 0;
    uncertain = false;
    async get(scope: VaultKeyScope) {
        if (this.state !== "ok") return { status: this.state } as const;
        const key = this.keys.get(JSON.stringify(scope));
        return key ? { status: "ok" as const, key: Buffer.from(key) } : { status: "missing" as const };
    }
    async set(scope: VaultKeyScope, key: Buffer) {
        this.writes++;
        this.keys.set(JSON.stringify(scope), Buffer.from(key));
        return { status: this.uncertain ? ("mutation-unconfirmed" as const) : ("ok" as const) };
    }
    async delete(scope: VaultKeyScope) {
        return {
            status: this.keys.delete(JSON.stringify(scope)) ? ("ok" as const) : ("missing" as const),
        };
    }
    async probe() {
        return { status: "ready" as const };
    }
}
const reference = {
    issuerId: "issuer",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    secretRef: "login",
    versionId: "22222222-2222-4222-8222-222222222222",
};
const device = {
    server: "https://control.example",
    runnerId: "33333333-3333-4333-8333-333333333333",
    workspaceId: reference.workspaceId,
    deviceToken: "sensitive-device-" + "d".repeat(43),
    expiresAt: "2027-12-01T00:00:00Z",
};
async function fixture(run: (directory: string, backend: MemoryKeys) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "veriq-vault-integration-"));
    const directory = join(root, "profile");
    const { privateDirectory } = await import("../src/host/private-files.ts");
    try {
        await privateDirectory(directory);
        await run(directory, new MemoryKeys());
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}
async function disk(directory: string): Promise<string> {
    const entries = await readdir(directory, { withFileTypes: true });
    return (
        await Promise.all(
            entries.map(async (entry) =>
                entry.isDirectory() ? disk(join(directory, entry.name)) : readFile(join(directory, entry.name), "utf8"),
            ),
        )
    ).join("\n");
}

test("SecretStore persists encrypted exact references and shares one stable key after reopening", async () =>
    fixture(async (directory, backend) => {
        const store = new SecretStore(directory, { backend });
        await store.set(reference, { password: "business-secret-marker" });
        assert.equal((await disk(directory)).includes("business-secret-marker"), false);
        assert.equal(backend.writes, 1);
        assert.deepEqual(await new SecretStore(directory, { backend }).resolve(reference), {
            password: "business-secret-marker",
        });
        await assert.rejects(store.resolve({ ...reference, versionId: device.runnerId }), /LOCAL_CREDENTIAL_MISSING/);
        await store.remove(reference);
        await assert.rejects(store.resolve(reference), /LOCAL_CREDENTIAL_MISSING/);
        assert.equal(backend.keys.size, 1);
    }));

test("SecretStore distinguishes locked unavailable and missing master key without replacement", async () =>
    fixture(async (directory, backend) => {
        const store = new SecretStore(directory, { backend });
        await store.set(reference, "protected");
        backend.state = "locked";
        await assert.rejects(store.resolve(reference), /VAULT_LOCKED/);
        backend.state = "unavailable";
        await assert.rejects(store.resolve(reference), /VAULT_UNAVAILABLE/);
        backend.state = "ok";
        backend.keys.clear();
        await assert.rejects(store.set(reference, "must-not-overwrite"), /VAULT_KEY_MISSING/);
        assert.equal(backend.writes, 1);
    }));

test("uncertain initial key write resumes exact version by readback without another key write", async () =>
    fixture(async (directory, backend) => {
        backend.uncertain = true;
        await assert.rejects(
            new SecretStore(directory, { backend }).set(reference, "first"),
            /VAULT_MUTATION_UNCONFIRMED/,
        );
        assert.equal(backend.writes, 1);
        const recovered = new SecretStore(directory, { backend });
        await recovered.set(reference, "after-recovery");
        assert.equal(await recovered.resolve(reference), "after-recovery");
        assert.equal(backend.writes, 1);
    }));

test("DeviceStore and business storage share profile key while remove preserves other purpose", async () =>
    fixture(async (directory, backend) => {
        const secrets = new SecretStore(directory, { backend });
        const store = new DeviceStore(directory, { backend });
        await secrets.set(reference, "retained-business-value");
        await store.save(device);
        assert.equal((await disk(directory)).includes(device.deviceToken), false);
        assert.deepEqual(await new DeviceStore(directory, { backend }).load(), device);
        await assert.rejects(store.save(device), /ALREADY_ENROLLED/);
        await store.remove();
        await assert.rejects(store.load(), { code: "ENOENT" });
        assert.equal(await secrets.resolve(reference), "retained-business-value");
        assert.equal(backend.writes, 1);
    }));

/**
 * A lost rotation response must retain the same encrypted candidate rather than generating a new
 * token, and the real local HTTP service records both requests as equal; the on-disk check also
 * covers the old device and the replacement secret in the candidate, and after recovery the business
 * credentials must still be usable with the candidate retired.
 */
test("encrypted DeviceStore rotation resumes the same request after a lost HTTP response", async () =>
    fixture(async (directory, backend) => {
        const { createServer } = await import("node:http");
        const { RuntimeClient } = await import("../src/agent/enrollment.ts");
        let candidate: { replacementToken: string; clientRequestId: string } | undefined;
        let requests = 0;
        const server = createServer(async (req, res) => {
            let wire = "";
            for await (const part of req) wire += part;
            const value = JSON.parse(wire);
            if (candidate) assert.deepEqual(value, candidate);
            else candidate = value;
            requests++;
            if (requests === 1) {
                req.socket.destroy();
                return;
            }
            res.end(
                JSON.stringify({
                    data: {
                        runnerId: device.runnerId,
                        workspaceId: device.workspaceId,
                        deviceToken: requirePresent(candidate).replacementToken,
                        expiresAt: device.expiresAt,
                    },
                }),
            );
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const address = server.address();
            assert(address && typeof address !== "string");
            const serverOrigin = `http://127.0.0.1:${address.port}`;
            const store = new DeviceStore(directory, { backend });
            await store.save({ ...device, server: serverOrigin });
            await assert.rejects(store.renew(new RuntimeClient(serverOrigin)), /NETWORK_UNAVAILABLE/);
            assert(candidate);
            assert.equal(await store.hasPendingRotation(), true);
            const bytes = await disk(directory);
            assert.equal(bytes.includes(device.deviceToken), false);
            assert.equal(bytes.includes(candidate.replacementToken), false);
            const recovered = await new DeviceStore(directory, { backend }).renew(new RuntimeClient(serverOrigin));
            assert.equal(recovered.deviceToken, candidate.replacementToken);
            assert.equal(await store.hasPendingRotation(), false);
            assert.equal(requests, 2);
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }));

/**
 * Business capacity is still computed from the old aggregate JSON, so a real storageState close
 * to one MiB produces more than one MiB of ciphertext; the second short value and the over-limit
 * failure separately verify that envelope overhead is not counted incorrectly and that
 * already-confirmed credentials are not changed after a rejection.
 */
test("large storageState keeps the original aggregate quota beyond one MiB ciphertext", async () =>
    fixture(async (directory, backend) => {
        const store = new SecretStore(directory, { backend });
        const value = { cookies: [{ value: "z".repeat(1024 * 1024 - 2048) }], origins: [] };
        await store.set(reference, value);
        await store.set({ ...reference, secretRef: "second" }, "small");
        assert.deepEqual(await store.resolve(reference), value);
        const entries = await readdir(join(directory, "vault"));
        const ciphertexts = await Promise.all(
            entries
                .filter((name) => name.startsWith("record-"))
                .map((name) => readFile(join(directory, "vault", name))),
        );
        assert(ciphertexts.some((bytes) => bytes.length > 1024 * 1024));
        await assert.rejects(store.set({ ...reference, secretRef: "tooBig" }, "q".repeat(4096)), /CONFIGURATION_LIMIT/);
        assert.deepEqual(await store.resolve(reference), value);
    }));

/**
 * A legacy profile may enter normal encrypted consumption only through an explicit stopped
 * migration; the test first uses the original public interfaces to create real plaintext, then
 * checks rejection, complete readback, and retirement. Existing business and device semantics are
 * preserved, and after migration a new instance may depend only on system keys and
 * already-published ciphertext.
 */
test("explicit stopped migration covers business device and rotation before retiring plaintext", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const { updatePrivate } = await import("../src/host/private-files.ts");
        await new SecretStore(directory).set(reference, { password: "legacy-marker" });
        await new DeviceStore(directory).save(device);
        const pending = {
            previous: device,
            clientRequestId: "44444444-4444-4444-8444-444444444444",
            replacementToken: "replacement-" + "r".repeat(43),
        };
        await updatePrivate(directory, "rotation.json", () => pending);
        await assert.rejects(new SecretStore(directory, { backend }).resolve(reference), /VAULT_MIGRATION_REQUIRED/);
        const profile = new CredentialProfile(directory, { backend });
        assert.equal(typeof profile.migrate, "function");
        await profile.migrate();
        assert.deepEqual(await new SecretStore(directory, { backend }).resolve(reference), {
            password: "legacy-marker",
        });
        assert.deepEqual(await new DeviceStore(directory, { backend }).load(), device);
        assert.equal(await new DeviceStore(directory, { backend }).hasPendingRotation(), true);
        for (const name of ["local-secrets.json", "device.json", "rotation.json"])
            await assert.rejects(readFile(join(directory, name)), { code: "ENOENT" });
        const bytes = await disk(directory);
        assert.equal(bytes.includes("legacy-marker"), false);
        assert.equal(bytes.includes(device.deviceToken), false);
        assert.equal(bytes.includes(pending.replacementToken), false);
    }));

/**
 * The real file permission fault occurs during retirement of old records after the manifest has
 * been committed, and the test does not simulate encryption or file interfaces; recovery must
 * complete the same deletion rather than falsely claiming rollback, re-running the update function,
 * or reactivating old ciphertext still on disk.
 */
test("post-commit retirement failure resumes cleanup without resurrecting deleted business data", async () =>
    fixture(async (directory, backend) => {
        const { chmod } = await import("node:fs/promises");
        const store = new SecretStore(directory, { backend });
        await store.set(reference, "retire-me");
        const vault = join(directory, "vault");
        const file = requirePresent((await readdir(vault)).find((name) => name.startsWith("record-")));
        await chmod(join(vault, file), 0o400);
        try {
            await assert.rejects(
                store.clear(),
                process.platform === "win32" ? /NATIVE_PRIVATE_REMOVE_FAILED/ : /VAULT_FILE_NOT_PRIVATE/,
            );
        } finally {
            await chmod(join(vault, file), 0o600);
        }
        await assert.rejects(new SecretStore(directory, { backend }).resolve(reference), /LOCAL_CREDENTIAL_MISSING/);
        await assert.rejects(readFile(join(vault, file)), { code: "ENOENT" });
        assert.equal(backend.writes, 1);
    }));

/**
 * A real cooperative lock held by an active Agent must block the entire migration transaction, and
 * the old plaintext bytes remain unchanged after the failure; the same explicit operation can
 * continue only after stopping ownership is released, and a momentary observation of a stopped state
 * must not be interpreted as still holding exclusive permission during migration.
 */
test("migration refuses active Agent ownership and preserves original bytes until release", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const { privateDirectory } = await import("../src/host/private-files.ts");
        const { default: lockfile } = await import("proper-lockfile");
        await new SecretStore(directory).set(reference, "owned-legacy");
        const before = await readFile(join(directory, "local-secrets.json"));
        const owner = join(directory, "agent-owner");
        await privateDirectory(owner);
        const release = await lockfile.lock(owner, { retries: 0 });
        try {
            await assert.rejects(new CredentialProfile(directory, { backend }).migrate(), /AGENT_RUNNING_STOP_FIRST/);
        } finally {
            await release();
        }
        assert.deepEqual(await readFile(join(directory, "local-secrets.json")), before);
        await new CredentialProfile(directory, { backend }).migrate();
        assert.equal(await new SecretStore(directory, { backend }).resolve(reference), "owned-legacy");
    }));

/**
 * A lost manifest must not allow existing ciphertext to be treated as an empty profile and a
 * replacement key to be generated; the test deletes the current private manifest and then calls the
 * real consumer again. The original key write count and already-persisted ciphertext must both be
 * preserved, and the explicit error requires restoring metadata rather than silently overwriting.
 */
test("missing profile manifest with existing ciphertext refuses replacement initialization", async () =>
    fixture(async (directory, backend) => {
        const { unlink } = await import("node:fs/promises");
        const store = new SecretStore(directory, { backend });
        await store.set(reference, "must-survive");
        const before = await readdir(join(directory, "vault"));
        await unlink(join(directory, "vault", "profile.json"));
        await assert.rejects(
            new SecretStore(directory, { backend }).set(reference, "replacement"),
            /VAULT_PROFILE_MISSING/,
        );
        assert.equal(backend.writes, 1);
        for (const name of before.filter((value) => value.startsWith("record-")))
            assert((await readFile(join(directory, "vault", name))).length > 0);
    }));

/**
 * A standalone CLI migration must also exclude a process that still holds desktop background
 * ownership, because an idle online lock does not prove offline execution has stopped; a rejection
 * under a real cooperative lock must occur before writing a key or retiring old plaintext, keeping
 * the original bytes and backend state unchanged.
 */
test("migration refuses a separately owned Desktop Agent even when the online Agent lock is free", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const { privateDirectory } = await import("../src/host/private-files.ts");
        const { default: lockfile } = await import("proper-lockfile");
        await new SecretStore(directory).set(reference, "desktop-owned-legacy");
        const owner = join(directory, "desktop-owner");
        await privateDirectory(owner);
        const release = await lockfile.lock(owner, { retries: 0 });
        try {
            await assert.rejects(new CredentialProfile(directory, { backend }).migrate(), /AGENT_RUNNING_STOP_FIRST/);
        } finally {
            await release();
        }
        assert.equal(backend.writes, 0);
        assert.equal(await new SecretStore(directory).resolve(reference), "desktop-owned-legacy");
    }));

/**
 * The envelope file entry must actually hold two MiB but reject one more byte, while the general
 * configuration entry keeps its original one-MiB limit; after an over-limit replacement attempt on a
 * confirmed file, the test verifies the original bytes are unchanged, and JavaScript character length
 * or the configuration limit cannot be treated as proof of native capability.
 */
test("vault file boundary accepts two MiB while oversized replacement and general config remain bounded", async () =>
    fixture(async (directory) => {
        const { VaultFiles } = await import("../src/credentials/files.ts");
        const { updatePrivate } = await import("../src/host/private-files.ts");
        const files = await VaultFiles.acquire(join(directory, "vault"));
        const value = "v".repeat(2 * 1024 * 1024);
        try {
            await files.write("profile-next.json", value);
            assert.equal(await files.read("profile-next.json"), value);
            await assert.rejects(files.write("profile-next.json", value + "x"), /VAULT_ENVELOPE_LIMIT/);
            assert.equal(await files.read("profile-next.json"), value);
            await assert.rejects(
                updatePrivate(directory, "bounded.json", () => value),
                /CONFIGURATION_LIMIT/,
            );
            await files.remove("profile-next.json");
            assert.equal(await files.read("profile-next.json"), undefined);
        } finally {
            await files.close();
        }
    }));

/**
 * Unknown stops and offline ownership being recovered cannot migrate even without a live Agent
 * lock; the test uses a real SQLite ownership transition, then closes the connection and reads it
 * again. Rejection occurs before system key creation and plaintext retirement, and stop is not
 * inferred from an in-memory Promise or a missing process.
 */
test("migration refuses durable quarantined and recovering worker ownership", async () =>
    fixture(async (directory, backend) => {
        const { LocalStore } = await import("../src/offline/store.ts");
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        await new SecretStore(directory).set(reference, "quarantined-legacy");
        const local = await LocalStore.open(join(directory, "offline"));
        const owner = local.reserve(reference.workspaceId, device.runnerId, reference.versionId);
        local.spawning(owner.runId, owner.attemptId, owner);
        local.stopped(
            owner.runId,
            {
                attemptId: owner.attemptId,
                processStopped: false,
                reason: "UNKNOWN_PROCESS",
                stoppedAt: new Date().toISOString(),
            },
            requirePresent(local.active()),
        );
        try {
            assert.equal(local.active()?.state, "QUARANTINED");
            await assert.rejects(
                new CredentialProfile(directory, { backend }).migrate(),
                /VAULT_RUNTIME_RECOVERY_REQUIRED/,
            );
            local.claimRecovery(requirePresent(local.active()));
            assert.equal(local.active()?.state, "RECOVERING");
            await assert.rejects(
                new CredentialProfile(directory, { backend }).migrate(),
                /VAULT_RUNTIME_RECOVERY_REQUIRED/,
            );
            assert.equal(backend.writes, 0);
            assert.equal(await new SecretStore(directory).resolve(reference), "quarantined-legacy");
        } finally {
            local.close();
        }
    }));

/**
 * The idle guard must actually stop another SQLite connection in the same process and an
 * independent OS process from inserting execution ownership, and the test uses the original reserve
 * API with the original three-second busy wait; only after the guard is released can the same real
 * child program register successfully, and merely checking a fictional lock flag is not enough.
 */
test("idle migration guard excludes concurrent reservations across connections and OS processes", async () =>
    fixture(async (directory) => {
        const { LocalStore } = await import("../src/offline/store.ts");
        const { spawnSync } = await import("node:child_process");
        const execution = join(directory, "offline");
        const holding = await LocalStore.open(execution);
        const competing = await LocalStore.open(execution);
        const release = holding.holdIdle();
        const script =
            `import {LocalStore} from ${JSON.stringify(new URL("../src/offline/store.ts", import.meta.url).href)};` +
            `let store;try {store=await LocalStore.open(process.argv[1]);` +
            `store.reserve('11111111-1111-4111-8111-111111111111','33333333-3333-4333-8333-333333333333','` +
            `22222222-2222-4222-8222-222222222222');}` +
            `catch(error){process.exitCode=String(error.message).includes('locked')?41:42;}finally{store?.close();}`;
        const child = () =>
            spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, execution], {
                timeout: 10000,
                encoding: "utf8",
                maxBuffer: 4096,
            });
        try {
            assert.throws(
                () => competing.reserve(reference.workspaceId, device.runnerId, reference.versionId),
                /locked/,
            );
            const blocked = child();
            assert.equal(blocked.error, undefined);
            assert.equal(blocked.signal, null);
            assert.equal(blocked.status, 41, blocked.stderr);
            assert.equal(holding.active(), undefined);
        } finally {
            release();
            competing.close();
            holding.close();
        }
        const accepted = child();
        assert.equal(accepted.error, undefined);
        assert.equal(accepted.signal, null);
        assert.equal(accepted.status, 0, accepted.stderr);
    }));

/**
 * A large number of short entries migrate at once from a real restricted legacy file into
 * independent authenticated records, with the business aggregate still under one MiB while the total
 * ciphertext actually exceeds two MiB; the test verifies every reference and checks retirement of the
 * legacy file, preventing the single-file envelope limit from being mistaken for whole-vault capacity
 * or coverage of only one large storageState.
 */
test("many short credentials preserve one MiB business quota beyond two MiB aggregate ciphertext", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const { updatePrivate } = await import("../src/host/private-files.ts");
        const values: Record<string, string> = {};
        const refs = Array.from({ length: 4000 }, (_, index) => ({
            ...reference,
            secretRef: `entry${String(index).padStart(4, "0")}`,
        }));
        for (const ref of refs)
            values[JSON.stringify([ref.issuerId, ref.workspaceId, ref.secretRef, ref.versionId])] =
                "synthetic-short-value-".padEnd(96, "x");
        assert(Buffer.byteLength(JSON.stringify(values)) < 1024 * 1024);
        await updatePrivate(directory, "local-secrets.json", () => values);
        const profile = new CredentialProfile(directory, { backend });
        await profile.migrate();
        const records = (await readdir(join(directory, "vault"))).filter((name) => name.startsWith("record-"));
        assert.equal(records.length, refs.length);
        let encryptedBytes = 0;
        for (const name of records) {
            const bytes = await readFile(join(directory, "vault", name));
            encryptedBytes += bytes.length;
            assert.equal(bytes.includes(Buffer.from("synthetic-short-value-")), false);
        }
        assert(encryptedBytes > 2 * 1024 * 1024);
        await profile.transaction(async (transaction) => {
            for (const ref of refs)
                assert.equal(await transaction.resolve(ref), "synthetic-short-value-".padEnd(96, "x"));
        });
        await assert.rejects(readFile(join(directory, "local-secrets.json")), { code: "ENOENT" });
        assert.equal(backend.writes, 1);
    }));

/**
 * Fault injection wraps only the return boundary after a real persistent file write; ciphertext,
 * manifests, logs, and recovery still run the formal implementation. An unknown failure in the staged
 * state keeps the old value, and an unknown failure after publication restores the new value, and
 * neither may run the caller callback again or generate a replacement system key.
 */
test("interrupted staged and unconfirmed published transactions recover exact values without replay", async () =>
    fixture(async (directory, backend) => {
        const { mock } = await import("node:test");
        const { VaultFiles } = await import("../src/credentials/files.ts");
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const profile = new CredentialProfile(directory, { backend });
        for (const member of ["profile-next.json", "profile.json"]) {
            await profile.transaction((tx) => tx.set(reference, "previous"));
            const original = VaultFiles.prototype.write;
            let interrupted = false;
            const fault = mock.method(
                VaultFiles.prototype,
                "write",
                async function (this: Awaited<ReturnType<typeof VaultFiles.acquire>>, name: string, value: string) {
                    await original.call(this, name, value);
                    if (!interrupted && name === member) {
                        interrupted = true;
                        throw new Error("VAULT_COMMIT_UNCONFIRMED");
                    }
                },
            );
            let calls = 0;
            try {
                await assert.rejects(
                    profile.transaction(async (tx) => {
                        calls++;
                        await tx.set(reference, "replacement");
                    }),
                    /VAULT_COMMIT_UNCONFIRMED/,
                );
            } finally {
                fault.mock.restore();
            }
            assert.equal(interrupted, true);
            assert.equal(calls, 1);
            assert.equal(
                await profile.transaction((tx) => tx.resolve(reference)),
                member === "profile.json" ? "replacement" : "previous",
            );
            assert.equal(calls, 1);
            for (const name of ["transaction.json", "profile-next.json"])
                await assert.rejects(readFile(join(directory, "vault", name)), { code: "ENOENT" });
            assert.equal(
                (await readdir(join(directory, "vault"))).filter((name) => name.startsWith("record-")).length,
                1,
            );
        }
        assert.equal(backend.writes, 1);
    }));

/**
 * An explicit migration encounters a second plaintext member retirement error after all ciphertext
 * has been verified, and must preserve the verified log and the original bytes that have not yet been
 * deleted; normal consumers continue to require migration, and the subsequent recovery only retires
 * the remaining fixed members without rewriting the master key or losing already-published business
 * and device data.
 */
test("partial plaintext retirement remains explicit and resumes verified migration", async () =>
    fixture(async (directory, backend) => {
        const { mock } = await import("node:test");
        const { VaultFiles } = await import("../src/credentials/files.ts");
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const { updatePrivate } = await import("../src/host/private-files.ts");
        const slot = JSON.stringify([
            reference.issuerId,
            reference.workspaceId,
            reference.secretRef,
            reference.versionId,
        ]);
        await updatePrivate(directory, "local-secrets.json", () => ({
            [slot]: "legacy-recovery-value",
        }));
        await updatePrivate(directory, "device.json", () => device);
        const before = await readFile(join(directory, "device.json"));
        const original = VaultFiles.prototype.remove;
        const fault = mock.method(
            VaultFiles.prototype,
            "remove",
            async function (this: Awaited<ReturnType<typeof VaultFiles.acquire>>, name: string) {
                if (name === "device.json") throw new Error("SYNTHETIC_RETIREMENT_FAILURE");
                return original.call(this, name);
            },
        );
        try {
            await assert.rejects(
                new CredentialProfile(directory, { backend }).migrate(),
                /SYNTHETIC_RETIREMENT_FAILURE/,
            );
        } finally {
            fault.mock.restore();
        }
        assert.equal(JSON.parse(await readFile(join(directory, "vault/migration.json"), "utf8")).phase, "verified");
        await assert.rejects(readFile(join(directory, "local-secrets.json")), { code: "ENOENT" });
        assert.deepEqual(await readFile(join(directory, "device.json")), before);
        await assert.rejects(new DeviceStore(directory, { backend }).load(), /VAULT_MIGRATION_REQUIRED/);
        await new CredentialProfile(directory, { backend }).migrate();
        assert.deepEqual(await new DeviceStore(directory, { backend }).load(), device);
        assert.equal(await new SecretStore(directory, { backend }).resolve(reference), "legacy-recovery-value");
        await assert.rejects(readFile(join(directory, "device.json")), { code: "ENOENT" });
        await assert.rejects(readFile(join(directory, "vault/migration.json")), { code: "ENOENT" });
        assert.equal(backend.writes, 1);
    }));

/**
 * When initialization is interrupted and the system truly has no original-version key, only explicit
 * recovery may establish a new version while preserving the same profile identity; the original
 * intent and exact retirement facts must remain in the non-secret log, and ordinary consumers visiting
 * repeatedly must not automatically generate a new key or overwrite already-published credentials.
 */
test("explicit empty initialization recovery changes only missing key version and preserves intent", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const profile = new CredentialProfile(directory, { backend });
        backend.uncertain = true;
        await assert.rejects(
            new SecretStore(directory, { backend }).set(reference, "not-published"),
            /VAULT_MUTATION_UNCONFIRMED/,
        );
        backend.keys.clear();
        backend.uncertain = false;
        const before = JSON.parse(await readFile(join(directory, "vault/profile.json"), "utf8"));
        await assert.rejects(new SecretStore(directory, { backend }).resolve(reference), /VAULT_KEY_MISSING/);
        assert.equal(backend.writes, 1);
        await profile.recoverInitialization();
        const after = JSON.parse(await readFile(join(directory, "vault/profile.json"), "utf8"));
        assert.equal(after.profileId, before.profileId);
        assert.notEqual(after.keyVersion, before.keyVersion);
        assert.equal(after.state, "active");
        assert.deepEqual(after.entries, {});
        const recovery = JSON.parse(await readFile(join(directory, "vault/initialization.json"), "utf8"));
        assert.deepEqual(recovery.previous, [
            { keyVersion: before.keyVersion, keyHash: before.keyHash, status: "absent" },
        ]);
        assert.equal(recovery.state, "active");
        assert.equal(backend.writes, 2);
        await new SecretStore(directory, { backend }).set(reference, "after-explicit-recovery");
        assert.equal(await new SecretStore(directory, { backend }).resolve(reference), "after-explicit-recovery");
        assert.equal(backend.writes, 2);
    }));

/**
 * An active profile with missing keys, a system lock, or residual ciphertext is not an empty
 * initialization, and explicit recovery must also reject while preserving the existing index and
 * secret files; the test directly manipulates its own test backend or files to create these states,
 * and the rejection path must not create a replacement key or retire the old version.
 */
test("initialization recovery refuses active missing keys locked vaults and residual ciphertext", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const profile = new CredentialProfile(directory, { backend });
        const store = new SecretStore(directory, { backend });
        backend.uncertain = true;
        await assert.rejects(store.set(reference, "unpublished"), /VAULT_MUTATION_UNCONFIRMED/);
        backend.uncertain = false;
        const before = await readFile(join(directory, "vault/profile.json"));
        backend.state = "locked";
        await assert.rejects(profile.recoverInitialization(), /VAULT_LOCKED/);
        assert.deepEqual(await readFile(join(directory, "vault/profile.json")), before);
        backend.state = "ok";
        const { VaultFiles } = await import("../src/credentials/files.ts");
        const files = await VaultFiles.acquire(join(directory, "vault"));
        const stray = "record-11111111-1111-4111-8111-111111111111.json";
        try {
            await files.write(stray, "synthetic residual");
            await assert.rejects(profile.recoverInitialization(), /VAULT_INITIALIZATION_DATA_PRESENT/);
            assert.equal(await files.read(stray), "synthetic residual");
            await files.remove(stray);
        } finally {
            await files.close();
        }
        await store.set(reference, "active-secret");
        backend.keys.clear();
        await assert.rejects(profile.recoverInitialization(), /VAULT_INITIALIZATION_NOT_PENDING/);
        assert.equal(backend.writes, 1);
    }));

/**
 * When the old version arrives late after the new version has been written to the system, recovery
 * cleans up only old keys whose checksum matches in the same explicit log; an uncertain delete result
 * keeps the state pending and blocks normal consumers, and a second explicit recovery only confirms
 * the original version is absent without replaying the new key write or replacing the
 * already-verified new version.
 */
test("initialization retirement uncertainty preserves exact late key cleanup without rewriting replacement", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        backend.uncertain = true;
        await assert.rejects(
            new SecretStore(directory, { backend }).set(reference, "unpublished"),
            /VAULT_MUTATION_UNCONFIRMED/,
        );
        const [oldScope, oldKey] = requirePresent([...backend.keys.entries()][0]);
        backend.keys.clear();
        backend.uncertain = false;
        let uncertainDelete = true;
        const delegated: VaultKeyBackend = {
            get: (scope) => backend.get(scope),
            probe: () => backend.probe(),
            async set(scope, key) {
                const result = await backend.set(scope, key);
                backend.keys.set(oldScope, Buffer.from(oldKey));
                return result;
            },
            async delete(scope) {
                const result = await backend.delete(scope);
                if (uncertainDelete) {
                    uncertainDelete = false;
                    return { status: "mutation-unconfirmed" };
                }
                return result;
            },
        };
        try {
            const profile = new CredentialProfile(directory, { backend: delegated });
            await assert.rejects(profile.recoverInitialization(), /VAULT_MUTATION_UNCONFIRMED/);
            const pending = JSON.parse(await readFile(join(directory, "vault/initialization.json"), "utf8"));
            assert.equal(pending.state, "pending");
            assert.equal(pending.previous[0].status, "pending");
            assert.equal(backend.keys.has(oldScope), false);
            await assert.rejects(
                new SecretStore(directory, { backend: delegated }).resolve(reference),
                /VAULT_INITIALIZATION_RECOVERY_REQUIRED/,
            );
            await profile.recoverInitialization();
            const completed = JSON.parse(await readFile(join(directory, "vault/initialization.json"), "utf8"));
            assert.deepEqual(completed.next, pending.next);
            assert.equal(completed.previous[0].status, "absent");
            assert.equal(completed.state, "active");
            assert.equal(backend.writes, 2);
        } finally {
            oldKey.fill(0);
        }
    }));

/**
 * When the recovery intent has been persisted but the next manifest publication was not executed,
 * a restart must preserve both exact old intents and create a separate inactive version, and must not
 * reuse the digest of the lost random key; the test injects an interruption after the real log
 * write-back, and finally verifies each retirement scope and the single usable system key.
 */
test("initialization recovery resumes a durable intent interrupted before manifest publication", async () =>
    fixture(async (directory, backend) => {
        const { CredentialProfile } = await import("../src/credentials/profile.ts");
        const { VaultFiles } = await import("../src/credentials/files.ts");
        const { mock } = await import("node:test");
        backend.uncertain = true;
        await assert.rejects(
            new SecretStore(directory, { backend }).set(reference, "unpublished"),
            /VAULT_MUTATION_UNCONFIRMED/,
        );
        backend.keys.clear();
        backend.uncertain = false;
        const original = VaultFiles.prototype.write;
        let injected = false;
        const fault = mock.method(
            VaultFiles.prototype,
            "write",
            async function (this: Awaited<ReturnType<typeof VaultFiles.acquire>>, name: string, value: string) {
                await original.call(this, name, value);
                if (name === "initialization.json" && !injected) {
                    injected = true;
                    throw new Error("VAULT_COMMIT_UNCONFIRMED");
                }
            },
        );
        try {
            await assert.rejects(
                new CredentialProfile(directory, { backend }).recoverInitialization(),
                /VAULT_COMMIT_UNCONFIRMED/,
            );
        } finally {
            fault.mock.restore();
        }
        const intent = JSON.parse(await readFile(join(directory, "vault/initialization.json"), "utf8"));
        assert.equal(backend.writes, 1);
        await new CredentialProfile(directory, { backend }).recoverInitialization();
        const completed = JSON.parse(await readFile(join(directory, "vault/initialization.json"), "utf8"));
        assert.equal(completed.previous.length, 2);
        assert.deepEqual(completed.previous[1], { ...intent.next, status: "absent" });
        assert.equal(completed.state, "active");
        assert.equal(backend.keys.size, 1);
        assert.equal(backend.writes, 2);
    }));
