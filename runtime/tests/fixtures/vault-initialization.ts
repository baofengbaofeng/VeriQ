/**
 * Empty-initialization recovery acceptance on the real OS backend writes a non-secret inactive intent only to a
 * random profile newly created for this test and first confirms that exact version is actually absent; it then
 * goes through formal recovery and consumer write-readback, and finally deletes precisely this test's old and new
 * versions without ever enumerating or touching a user's other system credentials.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CredentialProfile, type CredentialOptions } from "../../src/credentials/profile.ts";
import { VaultFiles } from "../../src/credentials/files.ts";
import { SecretStore } from "../../src/credentials/store.ts";

/**
 * The caller must provide the formal helper backend already verified by the target test; the fixture only prepares
 * an initialization boundary that truly has no business data and does not replace system calls. Return values are
 * limited to non-secret verification facts, and any recovery, read, or cleanup failure fails the original target
 * case, so fixture construction is not treated as an OS acceptance result.
 */
export async function verifyEmptyInitialization(directory: string, options: CredentialOptions) {
    const material = randomBytes(32);
    const pending = {
        version: 1,
        profileId: randomUUID(),
        keyVersion: randomUUID(),
        keyHash: createHash("sha256").update(material).digest("hex"),
        state: "initializing",
        entries: {},
    };
    material.fill(0);
    const files = await VaultFiles.acquire(join(directory, "vault"));
    try {
        await files.write("profile.json", JSON.stringify(pending));
    } finally {
        await files.close();
    }
    const original = { profileId: pending.profileId, keyVersion: pending.keyVersion };
    const ref = {
        issuerId: "owned",
        workspaceId: randomUUID(),
        secretRef: "recovered",
        versionId: randomUUID(),
    };
    try {
        assert.equal((await options.backend.get(original, AbortSignal.timeout(5000))).status, "missing");
        await assert.rejects(new SecretStore(directory, options).resolve(ref), /VAULT_KEY_MISSING/);
        await new CredentialProfile(directory, options).recoverInitialization();
        const active = JSON.parse(await readFile(join(directory, "vault/profile.json"), "utf8"));
        assert.equal(active.profileId, pending.profileId);
        assert.notEqual(active.keyVersion, pending.keyVersion);
        assert.equal(active.state, "active");
        await new SecretStore(directory, options).set(ref, "synthetic-recovered-secret");
        assert.equal(await new SecretStore(directory, options).resolve(ref), "synthetic-recovered-secret");
        const history = JSON.parse(await readFile(join(directory, "vault/initialization.json"), "utf8"));
        assert.equal(history.previous[0].keyVersion, original.keyVersion);
        assert.equal(history.previous[0].status, "absent");
        return {
            originalActuallyMissing: true,
            stableProfile: true,
            newExactVersion: true,
            consumerReadback: true,
            priorIntentRetained: true,
        };
    } finally {
        const current = JSON.parse(await readFile(join(directory, "vault/profile.json"), "utf8"));
        for (const scope of [original, { profileId: current.profileId, keyVersion: current.keyVersion }]) {
            assert(
                ["ok", "missing"].includes((await options.backend.delete(scope, AbortSignal.timeout(5000))).status),
                "VAULT_RECOVERY_KEY_CLEANUP_FAILED",
            );
            assert.equal((await options.backend.get(scope, AbortSignal.timeout(5000))).status, "missing");
        }
    }
}
