/**
 * Real system credential retirement acceptance creates a random standalone profile for this test, writes three
 * secret purposes through formal consumers, then invokes production whole deletion; all OS observations target the
 * exact version of that profile, and finally reads the actual absence facts, so an in-memory fixture or helper
 * exit is not treated as completion of the system service deletion.
 * 。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { CredentialProfile, type CredentialOptions } from "../../src/credentials/profile.ts";
import type { VaultKeyScope } from "../../src/credentials/backend.ts";
import { updatePrivate } from "../../src/host/private-files.ts";

/**
 * The caller supplies the target environment's real backend and this run's standalone directory, and the limited
 * facts returned contain no keys or business payloads; the test preserves the boundary between local retirement
 * and control-platform revocation, and real system secret cleanup must run and have its result verified
 * regardless of whether the main assertion succeeds.
 */
export async function verifyCredentialDeletion(directory: string, options: CredentialOptions) {
    const profile = new CredentialProfile(directory, options);
    const ref = {
        issuerId: "owned",
        workspaceId: randomUUID(),
        secretRef: "deletion",
        versionId: randomUUID(),
    };
    const device = {
        server: "https://control.example",
        workspaceId: ref.workspaceId,
        runnerId: randomUUID(),
        deviceToken: "synthetic-owned-deletion-device-token",
        expiresAt: "2027-01-01T00:00:00Z",
    };
    let scope: VaultKeyScope | undefined;
    let closeError: unknown;
    let result: {
        threePurposesRetired: boolean;
        exactKeyActuallyMissing: boolean;
        publicDataRetained: boolean;
        tombstoneRetained: boolean;
        restartCannotReinitialize: boolean;
    };
    try {
        await profile.transaction(async (tx) => {
            await tx.set(ref, "synthetic-owned-deletion-value");
            await tx.saveDevice(device, true);
            await tx.saveRotation({
                previous: device,
                clientRequestId: randomUUID(),
                replacementToken: "synthetic-owned-replacement-token",
            });
        });
        const manifest = JSON.parse(await readFile(join(directory, "vault/profile.json"), "utf8"));
        scope = { profileId: manifest.profileId, keyVersion: manifest.keyVersion };
        assert.equal(Object.keys(manifest.entries).length, 3);
        const present = await options.backend.get(scope, AbortSignal.timeout(5000));
        assert.equal(present.status, "ok");
        if (present.status === "ok") present.key.fill(0);
        await updatePrivate(directory, "public-marker.json", () => ({ public: "retained" }));
        const marker = await readFile(join(directory, "public-marker.json"));
        await profile.deleteCredentials();
        assert.equal((await options.backend.get(scope, AbortSignal.timeout(5000))).status, "missing");
        assert.deepEqual(await readdir(join(directory, "vault")), ["deletion.json"]);
        assert.deepEqual(await readFile(join(directory, "public-marker.json")), marker);
        const journal = JSON.parse(await readFile(join(directory, "vault/deletion.json"), "utf8"));
        assert.equal(journal.profileId, scope.profileId);
        assert.equal(journal.state, "deleted");
        assert.equal(journal.keys[0].keyVersion, scope.keyVersion);
        assert.equal(journal.keys[0].status, "absent");
        await assert.rejects(
            new CredentialProfile(directory, options).transaction((tx) => tx.device()),
            /VAULT_PROFILE_DELETED/,
        );
        await profile.deleteCredentials();
        result = {
            threePurposesRetired: true,
            exactKeyActuallyMissing: true,
            publicDataRetained: true,
            tombstoneRetained: true,
            restartCannotReinitialize: true,
        };
    } finally {
        if (!scope) {
            try {
                const manifest = JSON.parse(await readFile(join(directory, "vault/profile.json"), "utf8"));
                scope = { profileId: manifest.profileId, keyVersion: manifest.keyVersion };
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") closeError = error;
            }
        }
        if (scope) {
            assert(
                ["ok", "missing"].includes((await options.backend.delete(scope, AbortSignal.timeout(5000))).status),
                "VAULT_DELETION_FIXTURE_CLEANUP_FAILED",
            );
            assert.equal((await options.backend.get(scope, AbortSignal.timeout(5000))).status, "missing");
        }
    }
    if (closeError !== undefined) throw closeError;
    return result;
}
