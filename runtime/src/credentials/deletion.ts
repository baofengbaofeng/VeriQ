/**
 * Overall credential retirement handles only explicitly confirmed bounded ciphertext members and exact system key
 * versions, and the non-secret intent is persisted before any deletion; the completion marker continuously prevents
 * ordinary access from re-initializing, an unknown service result keeps the exact facts, and it does not claim remote
 * exactly-once or physical disk erasure.
 */
import { createHash } from "node:crypto";
import type { VaultKeyBackend } from "./backend.ts";
import type { VaultFiles } from "./files.ts";

const NAME = "deletion.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const RECORD = /^record-[0-9a-f-]{36}\.json$/;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function fail(status: string): never {
    throw new Error(`VAULT_${status.replaceAll("-", "_").toUpperCase()}`);
}
/**
 * The deletion plan contains only the verified profile identity, manifest digest, and non-secret checksums of all past
 * key versions, and the record list points exactly to this profile's ciphertext; the fields cannot be specified by the
 * renderer or a general path request, and the constructor must already hold the same stop ownership and profile lock.
 */
export type CredentialDeletion = {
    version: 1;
    profileId: string;
    manifestHash: string;
    state: "pending" | "deleted";
    records: string[];
    keys: Array<{ keyVersion: string; keyHash: string; status: "pending" | "absent" }>;
};
/**
 * The deletion journal is strictly parsed from the private file each time, and the bounded unique members and exact
 * field structure prevent corrupted metadata from authorizing arbitrary deletion; only a real absence is interpreted
 * as no deletion intent, and a parse failure or a completed journal still recording an unconfirmed key cannot enter
 * ordinary initialization.
 */
export async function readCredentialDeletion(files: VaultFiles): Promise<CredentialDeletion | undefined> {
    const wire = await files.read(NAME);
    if (wire === undefined) return undefined;
    let value: CredentialDeletion;
    try {
        value = JSON.parse(wire) as CredentialDeletion;
    } catch {
        return fail("deletion-corrupt");
    }
    if (
        !value ||
        Object.keys(value).sort().join() !== "keys,manifestHash,profileId,records,state,version" ||
        value.version !== 1 ||
        typeof value.profileId !== "string" ||
        !UUID.test(value.profileId) ||
        typeof value.manifestHash !== "string" ||
        !HASH.test(value.manifestHash) ||
        !["pending", "deleted"].includes(value.state) ||
        !Array.isArray(value.records) ||
        value.records.length > 20000 ||
        !value.records.every((name) => typeof name === "string" && RECORD.test(name)) ||
        new Set(value.records).size !== value.records.length ||
        !Array.isArray(value.keys) ||
        value.keys.length < 1 ||
        value.keys.length > 129 ||
        value.keys.some(
            (key) =>
                !key ||
                Object.keys(key).sort().join() !== "keyHash,keyVersion,status" ||
                typeof key.keyVersion !== "string" ||
                !UUID.test(key.keyVersion) ||
                typeof key.keyHash !== "string" ||
                !HASH.test(key.keyHash) ||
                !["pending", "absent"].includes(key.status),
        ) ||
        new Set(value.keys.map((key) => key.keyVersion)).size !== value.keys.length ||
        (value.state === "deleted" && value.keys.some((key) => key.status !== "absent"))
    )
        fail("deletion-corrupt");
    return value;
}
/**
 * All ordinary consumption and empty-initialization recovery must first observe the deletion marker, and unfinished and
 * finished states return stable errors respectively; this function reads only metadata and does not trigger key access,
 * file recovery, or profile regeneration, so the caller cannot inadvertently revoke the user's deletion decision.
 */
export async function requireNotDeleting(files: VaultFiles): Promise<void> {
    const journal = await readCredentialDeletion(files);
    if (journal) fail(journal.state === "deleted" ? "profile-deleted" : "profile-deletion-required");
}
async function observedKey(
    backend: VaultKeyBackend,
    journal: CredentialDeletion,
    entry: CredentialDeletion["keys"][number],
): Promise<boolean> {
    const result = await backend.get(
        { profileId: journal.profileId, keyVersion: entry.keyVersion },
        AbortSignal.timeout(5000),
    );
    if (result.status === "missing") return false;
    if (result.status !== "ok") fail(result.status);
    try {
        if (result.key.length !== 32 || digest(result.key) !== entry.keyHash) fail("key-conflict");
    } finally {
        result.key.fill(0);
    }
    return true;
}
/**
 * Retirement first verifies all existing exact keys and persists the intent, then deletes all ciphertext and the index,
 * and finally deletes each version and reads back to confirm absence; every explicit continuation first reads the
 * actual state, does not replay deletion when already absent, and a late-appearing old intent must also match the
 * original digest before retirement.
 */
export async function retireCredentialFiles(
    files: VaultFiles,
    backend: VaultKeyBackend,
    journal: CredentialDeletion,
): Promise<void> {
    if (!(await files.containsOnly([NAME, "profile.json", "initialization.json", ...journal.records])))
        fail("deletion-data-conflict");
    const manifest = await files.read("profile.json");
    if (manifest !== undefined && digest(manifest) !== journal.manifestHash) fail("deletion-conflict");
    let present = false;
    for (const entry of journal.keys) if (await observedKey(backend, journal, entry)) present = true;
    if (journal.state === "deleted" && !present) {
        if (!(await files.containsOnly([NAME]))) fail("deletion-data-conflict");
        return;
    }
    journal.state = "pending";
    await files.write(NAME, JSON.stringify(journal));
    for (const name of [...journal.records, "profile.json", "initialization.json"]) {
        await files.remove(name);
        if ((await files.read(name)) !== undefined) fail("deletion-unconfirmed");
    }
    for (const entry of journal.keys) {
        const scope = { profileId: journal.profileId, keyVersion: entry.keyVersion };
        if (await observedKey(backend, journal, entry)) {
            const result = await backend.delete(scope, AbortSignal.timeout(5000));
            if (result.status !== "ok" && result.status !== "missing") fail(result.status);
            if (await observedKey(backend, journal, entry)) fail("deletion-unconfirmed");
        }
        entry.status = "absent";
        await files.write(NAME, JSON.stringify(journal));
    }
    journal.state = "deleted";
    await files.write(NAME, JSON.stringify(journal));
}
