/**
 * Desktop migration tests verify the user entry through the actual bounded dispatcher and real private files, and
 * the in-memory backend only replaces the system service missing from the host; results contain only completion and
 * mode summaries, and secrets must continue to be read by the production ciphertext consumer and cannot be sent
 * back to the rendering UI.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, realpath } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDesktopProfileOwner } from "../../../runtime/src/credentials/ownership.ts";
import { DesktopAgent } from "../../../runtime/src/agent/desktop-service.ts";
import { SecretStore } from "../../../runtime/src/credentials/store.ts";
import type { VaultKeyBackend } from "../../../runtime/src/credentials/backend.ts";
import { assertAgentReconfigurationAllowed } from "../src/shared/credential-status.ts";

/**
 * After the control-source switch protection is extracted from the main process it must keep the original three
 * rejection conditions and the fixed error, and only an empty background allows subsequent settings operations; the
 * test calls the same policy consumed by the main process directly without importing the Electron entry that has
 * window and process-startup side effects.
 */
test("Agent reconfiguration preserves existing active online and enrolled guards", () => {
    assert.doesNotThrow(() => assertAgentReconfigurationAllowed({ active: null, online: false }));
    for (const state of [{ active: { state: "UNKNOWN" } }, { online: true }, { device: { id: "bound" } }])
        assert.throws(() => assertAgentReconfigurationAllowed(state), {
            message: "UNBIND_DEVICE_BEFORE_ORIGIN_CHANGE",
        });
});

/**
 * A source profile without a passed vault context still uses the real missing-file result of device.json to
 * indicate that enrollment has not happened, and tightening the system exception classification cannot block first
 * enrollment; the subsequent explicit path with missing engine inventory proves the request has passed the
 * credential precheck rather than the device-absence exception being thrown straight back.
 */
test("DesktopAgent preserves a genuinely unenrolled source profile", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "veriq-desktop-unenrolled-")));
    try {
        const agent = new DesktopAgent(directory, {
            origin: "https://control.example",
            engineDirectory: join(directory, "engine"),
            browserExecutable: join(directory, "absent-browser"),
        });
        const status = (await agent.dispatch({ operation: "status" })) as {
            credentialError?: string;
            device?: unknown;
        };
        assert.equal(status.credentialError, undefined);
        assert.equal(status.device, undefined);
        assert.doesNotThrow(() => assertAgentReconfigurationAllowed(status));
        await assert.rejects(
            agent.dispatch({ operation: "enroll", name: "first-device" }),
            process.platform === "darwin"
                ? { message: "DARWIN_NATIVE_DISTRIBUTION_REQUIRED" }
                : { code: "ENOENT", path: join(directory, "engine/inventory.json") },
        );
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("DesktopAgent exposes explicit migration through its guarded finite dispatch", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "veriq-desktop-vault-")));
    const keys = new Map<string, Buffer>();
    const backend: VaultKeyBackend = {
        async get(scope) {
            const key = keys.get(JSON.stringify(scope));
            return key ? { status: "ok", key: Buffer.from(key) } : { status: "missing" };
        },
        async set(scope, key) {
            keys.set(JSON.stringify(scope), Buffer.from(key));
            return { status: "ok" };
        },
        async delete(scope) {
            return { status: keys.delete(JSON.stringify(scope)) ? "ok" : "missing" };
        },
        async probe() {
            return { status: "ready" };
        },
    };
    const ref = {
        issuerId: "owned",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        secretRef: "login",
        versionId: "22222222-2222-4222-8222-222222222222",
    };
    const ownership = await acquireDesktopProfileOwner(directory);
    try {
        await new SecretStore(directory).set(ref, "desktop-legacy-value");
        const agent = new DesktopAgent(
            directory,
            {
                origin: "https://control.example",
                engineDirectory: join(directory, "engine"),
                browserExecutable: join(directory, "absent-browser"),
            },
            { backend, desktopOwner: ownership.owner },
        );
        const before = await readFile(join(directory, "local-secrets.json"));
        const status = (await agent.dispatch({ operation: "status" })) as {
            credentialError?: string;
            device?: unknown;
        };
        assert.equal(status.credentialError, "VAULT_MIGRATION_REQUIRED");
        assert.throws(() => assertAgentReconfigurationAllowed(status), {
            message: "UNBIND_DEVICE_BEFORE_ORIGIN_CHANGE",
        });
        assert.equal(status.device, undefined);
        assert.deepEqual(await readFile(join(directory, "local-secrets.json")), before);
        assert.equal(keys.size, 0);
        await assert.rejects(agent.dispatch({ operation: "enroll", name: "replacement" }), {
            message: "VAULT_MIGRATION_REQUIRED",
        });
        assert.deepEqual(await agent.dispatch({ operation: "migrateCredentials" }), {
            migrated: true,
            credentialMode: "os-vault",
        });
        assert.equal(await new SecretStore(directory, { backend }).resolve(ref), "desktop-legacy-value");
    } finally {
        await ownership.release();
        await rm(directory, { recursive: true, force: true });
    }
});

/**
 * GUI initialization recovery must pass the same bounded command latch, and the test backend first write genuinely
 * gets lost and produces no business ciphertext; dispatch returns only a non-secret mode summary on completion, and a
 * real consumer then verifies the new version is usable, so a button echo alone cannot claim a missing master key
 * has been recovered.
 */
test("DesktopAgent exposes explicit empty key initialization recovery", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "veriq-desktop-initialization-")));
    const keys = new Map<string, Buffer>();
    let failFirst = true;
    const backend: VaultKeyBackend = {
        async get(scope) {
            const key = keys.get(JSON.stringify(scope));
            return key ? { status: "ok", key: Buffer.from(key) } : { status: "missing" };
        },
        async set(scope, key) {
            if (failFirst) {
                failFirst = false;
                return { status: "mutation-unconfirmed" };
            }
            keys.set(JSON.stringify(scope), Buffer.from(key));
            return { status: "ok" };
        },
        async delete(scope) {
            return { status: keys.delete(JSON.stringify(scope)) ? "ok" : "missing" };
        },
        async probe() {
            return { status: "ready" };
        },
    };
    const ownership = await acquireDesktopProfileOwner(directory);
    try {
        const { DeviceStore } = await import("../../../runtime/src/agent/enrollment.ts");
        const device = new DeviceStore(directory, { backend });
        await assert.rejects(device.load(), /VAULT_MUTATION_UNCONFIRMED/);
        const agent = new DesktopAgent(
            directory,
            {
                origin: "https://control.example",
                engineDirectory: join(directory, "engine"),
                browserExecutable: join(directory, "absent-browser"),
            },
            { backend, desktopOwner: ownership.owner },
        );
        const status = (await agent.dispatch({ operation: "status" })) as {
            credentialError?: string;
            device?: unknown;
        };
        assert.equal(status.credentialError, "VAULT_KEY_MISSING");
        assert.equal(status.device, undefined);
        assert.equal(keys.size, 0);
        assert.deepEqual(await agent.dispatch({ operation: "recoverCredentialInitialization" }), {
            recovered: true,
            credentialMode: "os-vault",
        });
        await assert.rejects(device.load(), { code: "ENOENT" });
        const recovered = (await agent.dispatch({ operation: "status" })) as {
            credentialError?: string;
            device?: unknown;
            historyCount: number;
        };
        assert.equal(recovered.credentialError, undefined);
        assert.equal(recovered.device, undefined);
        assert.equal(recovered.historyCount, 0);
        assert.doesNotThrow(() => assertAgentReconfigurationAllowed(recovered));
        await assert.rejects(
            agent.dispatch({ operation: "enroll", name: "first-device" }),
            process.platform === "darwin"
                ? { message: "DARWIN_NATIVE_DISTRIBUTION_REQUIRED" }
                : { code: "ENOENT", path: join(directory, "engine/inventory.json") },
        );
        await assert.rejects(
            agent.dispatch({ operation: "recoverCredentialInitialization", force: true }),
            /AGENT_OPERATION_DENIED|INVALID/,
        );
    } finally {
        await ownership.release();
        await rm(directory, { recursive: true, force: true });
    }
});

/**
 * Status being reachable does not mean credentials are consumable; with a real ciphertext profile where the backend
 * is locked, unavailable or throws an unknown exception, the original key and files must be preserved; the test
 * polls repeatedly to verify the bounded error projection and that secrets do not leak, then restores the same
 * backend to read the original device, and a newly created empty profile cannot disguise the failure as unenrolled.
 */
test("DesktopAgent keeps credential failures visible without exposing secrets or replacing keys", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "veriq-desktop-locked-")));
    const keys = new Map<string, Buffer>();
    let blocked: "locked" | "unavailable" | "failed" | "unexpected" | "enoent" | "null" | "undefined" | undefined;
    let sets = 0;
    const backend: VaultKeyBackend = {
        async get(scope) {
            if (blocked === "enoent")
                throw Object.assign(new Error("backend service entry missing"), { code: "ENOENT" });
            if (blocked === "null") throw null;
            if (blocked === "undefined") throw undefined;
            if (blocked === "unexpected") throw new Error("private-path-and-secret-must-not-be-rendered");
            if (blocked) return { status: blocked };
            const key = keys.get(JSON.stringify(scope));
            return key ? { status: "ok", key: Buffer.from(key) } : { status: "missing" };
        },
        async set(scope, key) {
            sets++;
            keys.set(JSON.stringify(scope), Buffer.from(key));
            return { status: "ok" };
        },
        async delete(scope) {
            return { status: keys.delete(JSON.stringify(scope)) ? "ok" : "missing" };
        },
        async probe() {
            return { status: "ready" };
        },
    };
    const ownership = await acquireDesktopProfileOwner(directory);
    try {
        const { DeviceStore } = await import("../../../runtime/src/agent/enrollment.ts");
        const store = new DeviceStore(directory, { backend });
        const config = {
            server: "https://control.example",
            runnerId: "33333333-3333-4333-8333-333333333333",
            workspaceId: "11111111-1111-4111-8111-111111111111",
            deviceToken: "synthetic-secret-not-for-status",
            expiresAt: "2027-01-01T00:00:00Z",
        };
        await store.save(config);
        const before = await readFile(join(directory, "vault/profile.json"));
        const agent = new DesktopAgent(
            directory,
            {
                origin: config.server,
                engineDirectory: join(directory, "engine"),
                browserExecutable: join(directory, "absent-browser"),
            },
            { backend, desktopOwner: ownership.owner },
        );
        for (const [mode, code] of [
            ["locked", "VAULT_LOCKED"],
            ["unavailable", "VAULT_UNAVAILABLE"],
            ["failed", "VAULT_FAILED"],
            ["unexpected", "CREDENTIAL_ACCESS_FAILED"],
            ["enoent", "CREDENTIAL_ACCESS_FAILED"],
            ["null", "CREDENTIAL_ACCESS_FAILED"],
            ["undefined", "CREDENTIAL_ACCESS_FAILED"],
        ] as const) {
            blocked = mode;
            const status = (await agent.dispatch({ operation: "status" })) as {
                credentialError?: string;
                device?: unknown;
            };
            /**
             * A missing entry in the backend service itself cannot prove device enrollment does not exist, and the
             * public status, control-source protection and the real precheck result must be checked together; the
             * engine is deliberately missing to identify a path that passes the credential precheck, and a later
             * diagnosis failure cannot be taken as a security rejection.
             */
            if (mode === "enoent") {
                let reconfigurationAllowed = true;
                try {
                    assertAgentReconfigurationAllowed(status);
                } catch {
                    reconfigurationAllowed = false;
                }
                const enrollmentError = await agent.dispatch({ operation: "enroll", name: "replacement" }).then(
                    () => undefined,
                    (error: unknown) => error,
                );
                assert.deepEqual(
                    {
                        credentialError: status.credentialError,
                        reconfigurationAllowed,
                        enrollmentError: enrollmentError instanceof Error ? enrollmentError.message : enrollmentError,
                    },
                    {
                        credentialError: "CREDENTIAL_ACCESS_FAILED",
                        reconfigurationAllowed: false,
                        enrollmentError: "CREDENTIAL_ACCESS_FAILED",
                    },
                );
                assert(!JSON.stringify(status).includes("backend service entry missing"));
            }
            assert.equal(status.credentialError, code);
            assert.throws(() => assertAgentReconfigurationAllowed(status), {
                message: "UNBIND_DEVICE_BEFORE_ORIGIN_CHANGE",
            });
            assert.equal(status.device, undefined);
            assert(!JSON.stringify(status).includes(config.deviceToken));
            assert(!JSON.stringify(status).includes("private-path-and-secret"));
            await assert.rejects(store.load());
            await assert.rejects(agent.dispatch({ operation: "device" }));
            if (["locked", "unavailable", "failed"].includes(mode))
                await assert.rejects(agent.dispatch({ operation: "enroll", name: "replacement" }), {
                    message: code,
                });
            assert.deepEqual(await readFile(join(directory, "vault/profile.json")), before);
            assert.equal(sets, 1);
            assert.equal(keys.size, 1);
        }
        blocked = undefined;
        assert.deepEqual(await store.load(), config);
        const status = (await agent.dispatch({ operation: "status" })) as {
            credentialError?: string;
            device?: unknown;
        };
        assert.equal(status.credentialError, undefined);
        assert.deepEqual(status.device, { id: config.runnerId, workspaceId: config.workspaceId });
        await assert.rejects(agent.dispatch({ operation: "enroll", name: "replacement" }), {
            message: "ALREADY_ENROLLED",
        });
        /**
         * After an active profile loses the external key it still keeps the enrollment ciphertext and original
         * generation, and explicit empty-initialization recovery must reject while keeping zero new key writes; only
         * re-providing the original key can read back the same identity, and the recovery button cannot become a
         * business credential rebuild entry point.
         */
        const originalKeys = new Map(keys);
        keys.clear();
        assert.equal(
            ((await agent.dispatch({ operation: "status" })) as { credentialError: string }).credentialError,
            "VAULT_KEY_MISSING",
        );
        await assert.rejects(agent.dispatch({ operation: "device" }), /VAULT_KEY_MISSING/);
        await assert.rejects(agent.dispatch({ operation: "enroll", name: "replacement" }), /VAULT_KEY_MISSING/);
        await assert.rejects(
            agent.dispatch({ operation: "recoverCredentialInitialization" }),
            /VAULT_INITIALIZATION_NOT_PENDING/,
        );
        assert.equal(sets, 1);
        assert.equal(keys.size, 0);
        assert.deepEqual(await readFile(join(directory, "vault/profile.json")), before);
        for (const [scope, key] of originalKeys) keys.set(scope, key);
        assert.deepEqual(await store.load(), config);

        /**
         * The capture scope of the credential failure projection must not extend to resource directories or execution
         * databases, and genuine corruption must still reject the whole status read; these scenarios change only the
         * current test's private temporary profile, and verification cleanup is done by the outer layer without
         * touching any host evidence.
         */
        await writeFile(join(directory, "desktop-bundles.json"), "{", { mode: 0o600 });
        await assert.rejects(agent.dispatch({ operation: "status" }), SyntaxError);
        await rm(join(directory, "desktop-bundles.json"));
        const database = new DatabaseSync(join(directory, "offline/veriq.sqlite"));
        try {
            database.exec("ALTER TABLE veriq_local_runs RENAME COLUMN created_at TO damaged_created_at");
        } finally {
            database.close();
        }
        await assert.rejects(agent.dispatch({ operation: "status" }), /LOCAL_STORE_SCHEMA_UNSUPPORTED/);
        const unsupported = new DatabaseSync(join(directory, "offline/veriq.sqlite"));
        try {
            const installedVersion = unsupported.prepare("PRAGMA user_version").get()?.user_version;
            assert.equal(typeof installedVersion, "number");
            unsupported.exec(`PRAGMA user_version=${Number(installedVersion) + 1}`);
        } finally {
            unsupported.close();
        }
        await assert.rejects(agent.dispatch({ operation: "status" }), /LOCAL_STORE_VERSION_UNSUPPORTED/);
    } finally {
        await ownership.release();
        await rm(directory, { recursive: true, force: true });
    }
});
