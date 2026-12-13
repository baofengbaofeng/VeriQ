/**
 * The credential profile places the system key lifecycle, the private ciphertext index, and business consumers in the
 * same exclusive transaction, and keys stay only in memory and the system vault; the non-secret recovery journal binds
 * the exact profile and the old and new manifests, and does not guess from the latest version or re-invoke a business
 * update function.
 */
import { requireDefined, requirePresent } from "@veriq/contracts/required";
import { randomBytes, randomUUID, createHash, createHmac } from "node:crypto";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { requireStoppedHistory } from "../execution/stopped-history.ts";
import { LocalStore } from "../offline/store.ts";
import { validateSchema, type JsonValue } from "@veriq/contracts";
import type { VaultKeyBackend } from "./backend.ts";
import { openEnvelope, sealEnvelope, type EnvelopeBinding } from "./envelope.ts";
import { readCredentialDeletion, requireNotDeleting, retireCredentialFiles } from "./deletion.ts";
import { VaultFiles } from "./files.ts";
import { acquireDesktopProfileOwner, ownsDesktopProfile, type DesktopProfileOwner } from "./ownership.ts";
import type { SecretReference } from "./store.ts";
import type { DeviceConfig } from "../agent/enrollment.ts";

/**
 * The host explicitly provides the chosen bounded key backend, and the configuration file cannot specify an executable
 * path or an arbitrary plugin; tests also provide independent fixtures through the same interface, and the production
 * constructor does not inspect environment variables or secret content to decide whether to bypass the system service.
 */
export type CredentialOptions = { backend: VaultKeyBackend; desktopOwner?: DesktopProfileOwner };
/**
 * The rotation candidate follows the existing server idempotency protocol, and the old device and replacement token
 * must undergo authenticated encryption together; the request identifier is kept independently in the current private
 * index to form the expected authentication binding, and a recovery request is not chosen by itself from the payload
 * awaiting decryption.
 */
export type Rotation = {
    previous: DeviceConfig;
    clientRequestId: string;
    replacementToken: string;
};
type Reference = EnvelopeBinding["reference"];
type Entry = { file: string; purpose: EnvelopeBinding["purpose"]; reference?: Reference };
type Manifest = {
    version: 1;
    profileId: string;
    keyVersion: string;
    keyHash: string;
    state: "initializing" | "active";
    entries: Record<string, Entry>;
};
type Journal = {
    version: 1;
    profileId: string;
    keyVersion: string;
    phase: "preparing" | "prepared";
    previous: string;
    next: string;
    created: string[];
    retired: string[];
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const FILE = /^record-[0-9a-f-]{36}\.json$/;
const INDEX = "profile.json";
const JOURNAL = "transaction.json";
const STAGED = "profile-next.json";
const INITIALIZATION = "initialization.json";
type Initialization = {
    version: 1;
    profileId: string;
    state: "pending" | "active";
    previous: Array<{ keyVersion: string; keyHash: string; status: "pending" | "absent" }>;
    next: { keyVersion: string; keyHash: string };
};
const QUOTA = 1024 * 1024;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function fail(status: string): never {
    throw new Error(`VAULT_${status.replaceAll("-", "_").toUpperCase()}`);
}
function absent(): never {
    throw Object.assign(new Error("DEVICE_NOT_ENROLLED"), { code: "ENOENT" });
}
function parseManifest(wire: string): Manifest {
    let value: Manifest;
    try {
        value = JSON.parse(wire) as Manifest;
    } catch {
        return fail("profile-corrupt");
    }
    if (
        value?.version !== 1 ||
        !UUID.test(value.profileId) ||
        !UUID.test(value.keyVersion) ||
        !HASH.test(value.keyHash) ||
        !["initializing", "active"].includes(value.state) ||
        !value.entries ||
        typeof value.entries !== "object" ||
        Array.isArray(value.entries) ||
        Object.keys(value).sort().join() !== "entries,keyHash,keyVersion,profileId,state,version"
    )
        fail("profile-corrupt");
    for (const [slot, entry] of Object.entries(value.entries)) {
        if (
            !entry ||
            !FILE.test(entry.file) ||
            !["business", "device", "rotation"].includes(entry.purpose) ||
            (entry.purpose === "business"
                ? Object.keys(entry).sort().join() !== "file,purpose" || businessSlot(businessReference(slot)) !== slot
                : !entry.reference ||
                  typeof entry.reference !== "object" ||
                  Object.keys(entry).sort().join() !== "file,purpose,reference" ||
                  slot !== entry.purpose)
        )
            fail("profile-corrupt");
    }
    if (value.state === "initializing" && Object.keys(value.entries).length) fail("profile-corrupt");
    return value;
}
/**
 * The explicit recovery journal stores only the random key checksum and the exact retirement result of inactive
 * versions, keeping at most one hundred twenty-eight historical intents to bound the cost of corrupted data; the old
 * and new versions must be unique and belong to the same profile, and the journal cannot introduce business entries,
 * paths, or system credential targets by itself.
 */
function parseInitialization(wire: string): Initialization {
    let value: Initialization;
    try {
        value = JSON.parse(wire) as Initialization;
    } catch {
        return fail("initialization-corrupt");
    }
    if (
        value?.version !== 1 ||
        !UUID.test(value.profileId) ||
        !["pending", "active"].includes(value.state) ||
        Object.keys(value).sort().join() !== "next,previous,profileId,state,version" ||
        !value.next ||
        Object.keys(value.next).sort().join() !== "keyHash,keyVersion" ||
        !UUID.test(value.next.keyVersion) ||
        !HASH.test(value.next.keyHash) ||
        !Array.isArray(value.previous) ||
        value.previous.length < 1 ||
        value.previous.length > 128 ||
        value.previous.some(
            (entry) =>
                !entry ||
                Object.keys(entry).sort().join() !== "keyHash,keyVersion,status" ||
                !UUID.test(entry.keyVersion) ||
                !HASH.test(entry.keyHash) ||
                !["pending", "absent"].includes(entry.status) ||
                (value.state === "active" && entry.status !== "absent"),
        ) ||
        new Set([...value.previous.map((entry) => entry.keyVersion), value.next.keyVersion]).size !==
            value.previous.length + 1
    )
        fail("initialization-corrupt");
    return value;
}

function businessSlot(ref: SecretReference) {
    return JSON.stringify([ref.issuerId, ref.workspaceId, ref.secretRef, ref.versionId]);
}
function businessReference(slot: string): SecretReference {
    let tuple: unknown;
    try {
        tuple = JSON.parse(slot);
    } catch {
        return fail("profile-corrupt");
    }
    if (!Array.isArray(tuple) || tuple.length !== 4 || !tuple.every((value) => typeof value === "string"))
        fail("profile-corrupt");
    return {
        issuerId: requirePresent(tuple[0]),
        workspaceId: requirePresent(tuple[1]),
        secretRef: requirePresent(tuple[2]),
        versionId: requirePresent(tuple[3]),
    };
}
function binding(
    manifest: Manifest,
    entry: { purpose: Entry["purpose"]; reference: Reference | undefined },
): EnvelopeBinding {
    return {
        profileId: manifest.profileId,
        keyVersion: manifest.keyVersion,
        ...entry,
    } as EnvelopeBinding;
}

/**
 * The credential transaction accesses the three fixed purposes under the manifest authentication context, the business
 * reference is given by the caller, and the device generation comes from the current private manifest; new ciphertext
 * is first written under an immutable name and fully decrypted and read back, and only after success may the index be
 * published atomically, so an uncommitted file never becomes valid data.
 */
export class CredentialTransaction {
    constructor(
        private files: VaultFiles,
        private manifest: Manifest,
        private key: Buffer,
    ) {}
    private async read(slot: string, expected?: SecretReference): Promise<JsonValue | undefined> {
        const entry = this.manifest.entries[slot];
        if (!entry) return undefined;
        const wire = await this.files.read(entry.file);
        if (wire === undefined) fail("record-missing");
        return openEnvelope(
            wire,
            binding(
                this.manifest,
                expected
                    ? { purpose: "business", reference: expected }
                    : { purpose: entry.purpose, reference: entry.reference },
            ),
            this.key,
        );
    }
    private async commit(next: Manifest, payloads: Array<{ entry: Entry; reference: Reference; value: JsonValue }>) {
        const before = JSON.stringify(this.manifest);
        const after = JSON.stringify(next);
        const retained = new Set(Object.values(next.entries).map((entry) => entry.file));
        const journal: Journal = {
            version: 1,
            profileId: next.profileId,
            keyVersion: next.keyVersion,
            phase: "preparing",
            previous: digest(before),
            next: digest(after),
            created: payloads.map(({ entry }) => entry.file),
            retired: Object.values(this.manifest.entries)
                .map((entry) => entry.file)
                .filter((file) => !retained.has(file)),
        };
        if (Buffer.byteLength(after) > 2 * QUOTA) fail("index-limit");
        await this.files.write(JOURNAL, JSON.stringify(journal));
        for (const { entry, reference, value } of payloads) {
            const expected = binding(next, { purpose: entry.purpose, reference });
            const wire = sealEnvelope(value, expected, this.key);
            await this.files.write(entry.file, wire);
            const actual = await this.files.read(entry.file);
            if (actual !== wire) fail("readback-failed");
            openEnvelope(actual, expected, this.key);
        }
        await this.files.write(STAGED, after);
        if ((await this.files.read(STAGED)) !== after) fail("readback-failed");
        journal.phase = "prepared";
        await this.files.write(JOURNAL, JSON.stringify(journal));
        await this.files.write(INDEX, after);
        this.manifest = next;
        await recover(this.files, next, this.key);
    }
    private async put(slot: string, purpose: Entry["purpose"], reference: Reference, value: JsonValue) {
        const entry: Entry = {
            file: `record-${randomUUID()}.json`,
            purpose,
            ...(purpose === "business" ? {} : { reference }),
        };
        const next = structuredClone(this.manifest);
        next.entries[slot] = entry;
        await this.commit(next, [{ entry, reference, value }]);
    }

    /**
     * Business lookup must use the complete four-part reference authorized by the outer layer, and the current index
     * only decides which bounded file name to read and cannot complete the reference with a version a ciphertext
     * reports about itself; only a real missing entry produces a local credential miss, and key and authentication
     * errors continue to propagate.
     */
    async resolve(ref: SecretReference): Promise<JsonValue> {
        const value = await this.read(businessSlot(ref), ref);
        if (value === undefined) throw new Error("LOCAL_CREDENTIAL_MISSING");
        return value;
    }
    /**
     * Write capacity is computed from the complete plaintext JSON bytes of the original four-part key-value table, and
     * each old value is decrypted and verified before the replacement is added; envelope overhead is not counted toward
     * the business quota, while each actual file is still protected by an independent two-megabyte hard limit.
     */
    async set(ref: SecretReference, value: JsonValue): Promise<void> {
        const aggregate: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
        for (const [slot, entry] of Object.entries(this.manifest.entries)) {
            if (entry.purpose === "business")
                aggregate[slot] = requireDefined(await this.read(slot, businessReference(slot)));
        }
        aggregate[businessSlot(ref)] = value;
        if (Buffer.byteLength(JSON.stringify(aggregate)) > QUOTA) throw new Error("CONFIGURATION_LIMIT");
        await this.put(businessSlot(ref), "business", ref, value);
    }
    /**
     * Deleting a specified business reference or the whole business set only publishes the reduced index and retires
     * those files, without deleting other purposes or the master key; an interrupted cross-file cleanup keeps the exact
     * journal, and recovery does not reactivate entries already removed.
     */
    async removeBusiness(ref?: SecretReference): Promise<void> {
        const next = structuredClone(this.manifest);
        for (const [slot, entry] of Object.entries(next.entries)) {
            if (entry.purpose === "business" && (!ref || slot === businessSlot(ref))) delete next.entries[slot];
        }
        await this.commit(next, []);
    }
    /**
     * Device reads use the enrolled subject and stable generation saved in the current private index as the expected
     * context, and absence keeps the original public interface's ENOENT; the result must still undergo DeviceStore's
     * existing control-origin and server DTO validation, and successful decryption alone does not authorize
     * networking.
     */
    async device(): Promise<DeviceConfig> {
        return ((await this.read("device")) ?? absent()) as DeviceConfig;
    }
    /**
     * First device enrollment creates a new local generation, and a later rotation must keep the same server subject
     * and generation; capacity stays at the original sixty-five thousand five hundred thirty-six bytes, and create-only
     * is checked within the same transaction lock, not allowing an enrolled device to be overwritten.
     */
    async saveDevice(value: DeviceConfig, createOnly: boolean): Promise<void> {
        if (Buffer.byteLength(JSON.stringify(value)) > 65536) throw new Error("CONFIGURATION_LIMIT");
        const prior = this.manifest.entries.device;
        if (prior && createOnly) throw new Error("ALREADY_ENROLLED");
        const reference = {
            server: value.server,
            workspaceId: value.workspaceId,
            runnerId: value.runnerId,
            generation: prior?.reference && "generation" in prior.reference ? prior.reference.generation : randomUUID(),
        };
        if (prior) {
            const old = prior.reference as typeof reference;
            if (
                old.server !== reference.server ||
                old.workspaceId !== reference.workspaceId ||
                old.runnerId !== reference.runnerId
            )
                throw new Error("DEVICE_PRINCIPAL_CHANGED");
        }
        await this.put("device", "device", reference, value as JsonValue);
    }
    /**
     * Reading a pending rotation authenticates with the original request identifier fixed in the index, and only when
     * the candidate is absent may DeviceStore generate a new request; corruption or an uncertain commit must be
     * resolved first, and a new token cannot overwrite a rotation the unknown server has already accepted.
     */
    async rotation(): Promise<Rotation | undefined> {
        return (await this.read("rotation")) as Rotation | undefined;
    }
    /**
     * The rotation journal stores the ciphertext of the complete old credential and the replacement token, bound
     * together with the current enrolled generation and the fixed request identifier; it is published only when the
     * current device exists and the business body is within the original capacity, ensuring recovery by the same
     * candidate before a network call begins.
     */
    async saveRotation(value: Rotation): Promise<void> {
        const current = this.manifest.entries.device;
        if (!current) absent();
        if (Buffer.byteLength(JSON.stringify(value)) > 65536) throw new Error("CONFIGURATION_LIMIT");
        await this.put(
            "rotation",
            "rotation",
            { ...current.reference, clientRequestId: value.clientRequestId } as Reference,
            value as JsonValue,
        );
    }
    /**
     * Migration is called only by the profile entry holding stop ownership, and the source file checksum uses the
     * master key HMAC rather than an ordinary digest a password could be guessed offline; all purposes are written into
     * the same new manifest and read back before marking retirable, and recovery handles only the three fixed legacy
     * file names.
     */
    async migrate(root: VaultFiles): Promise<void> {
        const names = ["local-secrets.json", "device.json", "rotation.json"] as const;
        type Migration = {
            version: 1;
            profileId: string;
            keyVersion: string;
            phase: "copying" | "verified";
            sources: Partial<Record<(typeof names)[number], string>>;
        };
        const existing = await this.files.read("migration.json");
        let journal: Migration;
        if (existing === undefined) {
            const sources: Migration["sources"] = {};
            for (const name of names) {
                const wire = await root.read(name);
                if (wire !== undefined) sources[name] = createHmac("sha256", this.key).update(wire).digest("hex");
            }
            journal = {
                version: 1,
                profileId: this.manifest.profileId,
                keyVersion: this.manifest.keyVersion,
                phase: "copying",
                sources,
            };
            await this.files.write("migration.json", JSON.stringify(journal));
        } else {
            try {
                journal = JSON.parse(existing) as Migration;
            } catch {
                return fail("migration-corrupt");
            }
            if (
                journal?.version !== 1 ||
                journal.profileId !== this.manifest.profileId ||
                journal.keyVersion !== this.manifest.keyVersion ||
                !["copying", "verified"].includes(journal.phase) ||
                !journal.sources ||
                typeof journal.sources !== "object" ||
                Object.entries(journal.sources).some(
                    ([name, mac]) =>
                        !names.includes(name as (typeof names)[number]) || typeof mac !== "string" || !HASH.test(mac),
                )
            )
                fail("migration-corrupt");
        }
        const source: Partial<Record<(typeof names)[number], string>> = {};
        for (const name of names) {
            const wire = await root.read(name);
            if (wire === undefined) {
                if (journal.phase === "copying" && journal.sources[name]) fail("migration-source-changed");
            } else {
                if (createHmac("sha256", this.key).update(wire).digest("hex") !== journal.sources[name])
                    fail("migration-source-changed");
                source[name] = wire;
            }
        }
        if (journal.phase === "copying") {
            const next = structuredClone(this.manifest);
            next.entries = {};
            const payloads: Array<{ entry: Entry; reference: Reference; value: JsonValue }> = [];
            const add = (slot: string, purpose: Entry["purpose"], reference: Reference, value: JsonValue) => {
                const entry: Entry = {
                    file: `record-${randomUUID()}.json`,
                    purpose,
                    ...(purpose === "business" ? {} : { reference }),
                };
                next.entries[slot] = entry;
                payloads.push({ entry, reference, value });
            };
            if (source["local-secrets.json"] !== undefined) {
                const wire = source["local-secrets.json"];
                if (Buffer.byteLength(wire) > QUOTA) throw new Error("CONFIGURATION_LIMIT");
                let values: Record<string, JsonValue>;
                try {
                    values = JSON.parse(wire) as Record<string, JsonValue>;
                } catch {
                    return fail("migration-source-corrupt");
                }
                if (
                    !values ||
                    typeof values !== "object" ||
                    Array.isArray(values) ||
                    validateSchema("JsonValue", values).length
                )
                    fail("migration-source-corrupt");
                for (const [slot, value] of Object.entries(values))
                    add(slot, "business", businessReference(slot), value);
            }
            let deviceReference: Reference | undefined;
            if (source["device.json"] !== undefined) {
                const wire = source["device.json"];
                if (Buffer.byteLength(wire) > 65536) throw new Error("CONFIGURATION_LIMIT");
                let value: DeviceConfig;
                try {
                    value = JSON.parse(wire) as DeviceConfig;
                } catch {
                    return fail("migration-source-corrupt");
                }
                const { server, ...receipt } = value;
                if (validateSchema("DeviceCredentialsDTO", receipt).length) fail("migration-source-corrupt");
                const old = this.manifest.entries.device?.reference;
                deviceReference = {
                    server,
                    workspaceId: value.workspaceId,
                    runnerId: value.runnerId,
                    generation: old && "generation" in old ? old.generation : randomUUID(),
                };
                add("device", "device", deviceReference, value as JsonValue);
            }
            if (source["rotation.json"] !== undefined) {
                const wire = source["rotation.json"];
                if (Buffer.byteLength(wire) > 65536 || !deviceReference) fail("migration-source-corrupt");
                let value: Rotation;
                try {
                    value = JSON.parse(wire) as Rotation;
                } catch {
                    return fail("migration-source-corrupt");
                }
                if (
                    !value.previous ||
                    !UUID.test(value.clientRequestId) ||
                    typeof value.replacementToken !== "string" ||
                    value.previous.server !== (deviceReference as { server: string }).server ||
                    value.previous.workspaceId !== (deviceReference as { workspaceId: string }).workspaceId ||
                    value.previous.runnerId !== (deviceReference as { runnerId: string }).runnerId
                )
                    fail("migration-source-corrupt");
                add(
                    "rotation",
                    "rotation",
                    { ...deviceReference, clientRequestId: value.clientRequestId } as Reference,
                    value as JsonValue,
                );
            }
            await this.commit(next, payloads);
            journal.phase = "verified";
            await this.files.write("migration.json", JSON.stringify(journal));
        }
        for (const [slot, entry] of Object.entries(this.manifest.entries))
            await this.read(slot, entry.purpose === "business" ? businessReference(slot) : undefined);
        for (const name of names) if (journal.sources[name]) await root.remove(name);
        await this.files.remove("migration.json");
    }
    /**
     * Device deletion first retires the rotation and the device together in the same new manifest, and completing only
     * the rotation deletes only the candidate; business ciphertext and the system master key remain usable, and a
     * deletion journal failure is not misreported as the whole profile being fully cleaned or physically erased.
     */
    async removeDevice(rotationOnly = false): Promise<void> {
        const next = structuredClone(this.manifest);
        delete next.entries.rotation;
        if (!rotationOnly) {
            if (!next.entries.device) absent();
            delete next.entries.device;
        }
        await this.commit(next, []);
    }
}

/**
 * Recovery accepts only the bounded journal bound to the current profile and the exact old and new manifest digests;
 * the preparation stage cleans only new files not yet published, and the prepared stage completes the same definite
 * commit; it does not execute business callbacks, generate replacement keys, or clean arbitrary paths.
 */
async function recover(files: VaultFiles, manifest: Manifest, key: Buffer): Promise<Manifest> {
    const wire = await files.read(JOURNAL);
    if (wire === undefined) return manifest;
    let journal: Journal;
    try {
        journal = JSON.parse(wire) as Journal;
    } catch {
        return fail("journal-corrupt");
    }
    if (
        journal?.version !== 1 ||
        journal.profileId !== manifest.profileId ||
        journal.keyVersion !== manifest.keyVersion ||
        !["preparing", "prepared"].includes(journal.phase) ||
        !HASH.test(journal.previous) ||
        !HASH.test(journal.next) ||
        !Array.isArray(journal.created) ||
        !Array.isArray(journal.retired) ||
        ![...journal.created, ...journal.retired].every((name) => typeof name === "string" && FILE.test(name))
    )
        fail("journal-corrupt");
    const currentHash = digest(JSON.stringify(manifest));
    if (journal.phase === "preparing") {
        if (currentHash !== journal.previous) fail("journal-conflict");
        const live = new Set(Object.values(manifest.entries).map((entry) => entry.file));
        if (journal.created.some((name) => live.has(name))) fail("journal-conflict");
        for (const name of journal.created) await files.remove(name);
    } else {
        const staged = await files.read(STAGED);
        if (!staged || digest(staged) !== journal.next || ![journal.previous, journal.next].includes(currentHash))
            fail("journal-conflict");
        const next = parseManifest(staged);
        if (
            next.profileId !== manifest.profileId ||
            next.keyVersion !== manifest.keyVersion ||
            next.keyHash !== manifest.keyHash
        )
            fail("journal-conflict");
        for (const [slot, entry] of Object.entries(next.entries)) {
            if (!journal.created.includes(entry.file)) continue;
            const encrypted = await files.read(entry.file);
            if (encrypted === undefined) fail("record-missing");
            openEnvelope(
                encrypted,
                binding(next, {
                    purpose: entry.purpose,
                    reference: entry.purpose === "business" ? businessReference(slot) : entry.reference,
                }),
                key,
            );
        }
        if (currentHash === journal.previous) await files.write(INDEX, staged);
        manifest = next;
        const live = new Set(Object.values(manifest.entries).map((entry) => entry.file));
        if (journal.retired.some((name) => live.has(name))) fail("journal-conflict");
        for (const name of journal.retired) await files.remove(name);
    }
    await files.remove(JOURNAL);
    await files.remove(STAGED);
    return manifest;
}

/**
 * The profile object is constructed by the host's explicit backend, all consumers share the same directory cooperation
 * lock, and one lock-holding callback may commit the rotation candidate and the formal device in sequence; the callback
 * is invoked only once, and on failure it only releases resources without automatically repeating network requests or
 * key writes.
 */
export class CredentialProfile {
    constructor(
        readonly directory: string,
        private options: CredentialOptions,
    ) {}

    /**
     * Explicit migration holds the Agent stop ownership and the same profile transaction lock throughout the reading,
     * ciphertext publication, complete verification, and plaintext retirement; a running Agent makes acquisition fail,
     * and a one-time status check cannot be treated as continuous stop proof or bypass an existing runner.
     */
    async migrate(): Promise<void> {
        await this.withStoppedProfile((root) => this.withTransaction((tx) => tx.migrate(root), true));
    }

    /**
     * When the user explicitly deletes all credentials, the whole profile stays stopped and exclusive, retiring only
     * business, device, and rotation ciphertext and the exact system keys; the trust root, public keys, history, and
     * non-secret configuration are retained, the completion marker prevents ordinary calls from rebuilding
     * automatically, and a partial failure can only explicitly continue the original intent.
     */
    async deleteCredentials(): Promise<void> {
        await this.withStoppedProfile(() =>
            this.withLockedFiles(async (root, files) => {
                for (const legacy of ["local-secrets.json", "device.json", "rotation.json"])
                    if ((await root.read(legacy)) !== undefined) fail("migration-required");
                const pending = await readCredentialDeletion(files);
                if (pending) return retireCredentialFiles(files, this.options.backend, pending);
                for (const name of [JOURNAL, STAGED, "migration.json"])
                    if ((await files.read(name)) !== undefined) fail("deletion-recovery-required");
                const wire = await files.read(INDEX);
                if (wire === undefined) fail("profile-missing");
                const manifest = parseManifest(wire);
                const initialization = await files.read(INITIALIZATION);
                const recovery = initialization === undefined ? undefined : parseInitialization(initialization);
                if (
                    recovery &&
                    (recovery.state !== "active" ||
                        recovery.profileId !== manifest.profileId ||
                        recovery.next.keyVersion !== manifest.keyVersion ||
                        recovery.next.keyHash !== manifest.keyHash)
                )
                    fail("initialization-recovery-required");
                await retireCredentialFiles(files, this.options.backend, {
                    version: 1,
                    profileId: manifest.profileId,
                    manifestHash: digest(wire),
                    state: "pending",
                    records: [...new Set(Object.values(manifest.entries).map((entry) => entry.file))],
                    keys: [
                        ...(recovery?.previous ?? []).map((entry) => ({
                            keyVersion: entry.keyVersion,
                            keyHash: entry.keyHash,
                            status: "pending" as const,
                        })),
                        {
                            keyVersion: manifest.keyVersion,
                            keyHash: manifest.keyHash,
                            status: "pending",
                        },
                    ],
                });
            }),
        );
    }

    /**
     * Only an explicit user request may recover a truly empty inactive initialization, and the original version must
     * read exactly as missing before a new random version can be created; the same profile identity is kept, the old
     * intent and per-version absence proof are continuously kept in the non-secret journal, and active credentials,
     * residual ciphertext, and unknown states can never be reset.
     */
    async recoverInitialization(): Promise<void> {
        await this.withStoppedProfile(() =>
            this.withLockedFiles(async (_root, files) => {
                await requireNotDeleting(files);
                const wire = await files.read(INDEX);
                if (wire === undefined) fail("initialization-not-pending");
                let manifest = parseManifest(wire);
                const logged = await files.read(INITIALIZATION);
                let journal = logged === undefined ? undefined : parseInitialization(logged);
                if (manifest.state === "active" && journal?.state !== "pending") fail("initialization-not-pending");
                if (Object.keys(manifest.entries).length || !(await files.containsOnly([INDEX, INITIALIZATION])))
                    fail("initialization-data-present");
                if (journal) {
                    if (journal.profileId !== manifest.profileId) fail("initialization-conflict");
                    const previous = requirePresent(journal.previous.at(-1));
                    if (
                        manifest.keyVersion === previous.keyVersion &&
                        manifest.keyHash === previous.keyHash &&
                        manifest.state === "initializing"
                    ) {
                        manifest = { ...manifest, ...journal.next };
                        await files.write(INDEX, JSON.stringify(manifest));
                    } else if (
                        manifest.keyVersion !== journal.next.keyVersion ||
                        manifest.keyHash !== journal.next.keyHash
                    ) {
                        fail("initialization-conflict");
                    }
                }
                const readKey = async () => {
                    const result = await this.options.backend.get(
                        { profileId: manifest.profileId, keyVersion: manifest.keyVersion },
                        AbortSignal.timeout(5000),
                    );
                    if (result.status === "missing") return false;
                    if (result.status !== "ok") fail(result.status);
                    try {
                        if (result.key.length !== 32 || digest(result.key) !== manifest.keyHash) fail("key-conflict");
                    } finally {
                        result.key.fill(0);
                    }
                    return true;
                };
                /**
                 * An old version may be retired only within the scope of the explicitly recorded profile, first
                 * verifying the random key checksum and then calling the exact delete; if a mutation fails or absence
                 * cannot be confirmed after deletion, it stays pending, and the next run verifies only the original
                 * intent and does not pass off an uncertain return as the key being cleaned.
                 */
                const retire = async () => {
                    if (!journal) return;
                    for (const previous of journal.previous) {
                        if (previous.status === "absent") continue;
                        const scope = {
                            profileId: journal.profileId,
                            keyVersion: previous.keyVersion,
                        };
                        const result = await this.options.backend.get(scope, AbortSignal.timeout(5000));
                        if (result.status === "ok") {
                            try {
                                if (result.key.length !== 32 || digest(result.key) !== previous.keyHash)
                                    fail("key-conflict");
                            } finally {
                                result.key.fill(0);
                            }
                            const removed = await this.options.backend.delete(scope, AbortSignal.timeout(5000));
                            if (!["ok", "missing"].includes(removed.status)) fail(removed.status);
                            const after = await this.options.backend.get(scope, AbortSignal.timeout(5000));
                            if (after.status === "ok") {
                                after.key.fill(0);
                                fail("mutation-unconfirmed");
                            }
                            if (after.status !== "missing") fail(after.status);
                        } else if (result.status !== "missing") fail(result.status);
                        previous.status = "absent";
                        await files.write(INITIALIZATION, JSON.stringify(journal));
                    }
                };
                let present = await readKey();
                if (!present) {
                    if (manifest.state !== "initializing") fail("key-missing");
                    await retire();
                    if ((journal?.previous.length ?? 0) >= 128) fail("initialization-recovery-limit");
                    const key = randomBytes(32);
                    try {
                        const next = { keyVersion: randomUUID(), keyHash: digest(key) };
                        journal = {
                            version: 1,
                            profileId: manifest.profileId,
                            state: "pending",
                            previous: [
                                ...(journal?.previous ?? []),
                                {
                                    keyVersion: manifest.keyVersion,
                                    keyHash: manifest.keyHash,
                                    status: "pending",
                                },
                            ],
                            next,
                        };
                        await files.write(INITIALIZATION, JSON.stringify(journal));
                        manifest = { ...manifest, ...next };
                        await files.write(INDEX, JSON.stringify(manifest));
                        const result = await this.options.backend.set(
                            { profileId: manifest.profileId, keyVersion: manifest.keyVersion },
                            key,
                            AbortSignal.timeout(5000),
                        );
                        if (result.status !== "ok") fail(result.status);
                        present = await readKey();
                        if (!present) fail("key-missing");
                    } finally {
                        key.fill(0);
                    }
                }
                manifest.state = "active";
                await files.write(INDEX, JSON.stringify(manifest));
                await retire();
                if (journal) {
                    journal.state = "active";
                    await files.write(INITIALIZATION, JSON.stringify(journal));
                }
            }),
        );
    }

    /**
     * Migration and empty-initialization recovery share the same continuous stop boundary, and the private operation is
     * called only after the execution journal, online ownership, and offline SQLite occupation all pass; resources are
     * always released in reverse order of transaction, database, Agent, and desktop ownership, and a failure does not
     * authorize force-killing or cleaning unknown execution.
     */
    private async withStoppedProfile<T>(run: (root: VaultFiles) => Promise<T>): Promise<T> {
        const root = await VaultFiles.acquire(this.directory);
        let owner: VaultFiles | undefined;
        let release: (() => Promise<void>) | undefined;
        let desktopRelease: (() => Promise<void>) | undefined;
        let idle: (() => void) | undefined;
        let executions: LocalStore | undefined;
        try {
            owner = await VaultFiles.acquire(join(this.directory, "agent-owner"));
            if (this.options.desktopOwner) {
                if (!ownsDesktopProfile(this.options.desktopOwner, this.directory)) fail("owner-invalid");
            } else {
                desktopRelease = (
                    await acquireDesktopProfileOwner(this.directory).catch((error: NodeJS.ErrnoException) => {
                        if (error.code === "ELOCKED") throw new Error("AGENT_RUNNING_STOP_FIRST");
                        throw error;
                    })
                ).release;
            }
            release = await lockfile
                .lock(join(this.directory, "agent-owner"), { realpath: false, retries: 0 })
                .catch(() => {
                    throw new Error("AGENT_RUNNING_STOP_FIRST");
                });
            await requireStoppedHistory(join(this.directory, "agent"));
            executions = await LocalStore.open(join(this.directory, "offline"));
            idle = executions.holdIdle();
            return await run(root);
        } finally {
            try {
                try {
                    idle?.();
                } finally {
                    executions?.close();
                }
            } finally {
                try {
                    await release?.();
                } finally {
                    try {
                        await desktopRelease?.();
                    } finally {
                        try {
                            await owner?.close();
                        } finally {
                            await root.close();
                        }
                    }
                }
            }
        }
    }

    /**
     * Consumer transactions use only the explicit key backend and the current profile, and an ordinary call cannot
     * start migration or read back leftover plaintext; the implementation reuses single-lock resource management
     * through the private entry, and a business callback is not automatically repeated because of a backend failure,
     * unknown commit, or recovery journal.
     */
    async transaction<T>(run: (transaction: CredentialTransaction) => Promise<T>): Promise<T> {
        return this.withTransaction(run, false);
    }

    /**
     * The transaction entry first obtains the private directory and the existing device lock, then recovers the bounded
     * file journal and reads the exact system key; a new profile first persists the initialization intent and random
     * key checksum, an unknown OS write keeps only the recovery fact, and a later read goes only by the original
     * version without overwriting.
     */
    private async withTransaction<T>(
        run: (transaction: CredentialTransaction) => Promise<T>,
        migrating: boolean,
    ): Promise<T> {
        return this.withLockedFiles(async (root, files) => {
            let key: Buffer | undefined;
            try {
                await requireNotDeleting(files);
                if (!migrating) {
                    if ((await files.read("migration.json")) !== undefined) fail("migration-required");
                    for (const legacy of ["local-secrets.json", "device.json", "rotation.json"])
                        if ((await root.read(legacy)) !== undefined) fail("migration-required");
                }
                const initialization = await files.read(INITIALIZATION);
                const recovery = initialization === undefined ? undefined : parseInitialization(initialization);
                if (recovery?.state === "pending") fail("initialization-recovery-required");
                const wire = await files.read(INDEX);
                let manifest: Manifest;
                if (wire === undefined) {
                    if (!(await files.empty())) fail("profile-missing");
                    key = randomBytes(32);
                    manifest = {
                        version: 1,
                        profileId: randomUUID(),
                        keyVersion: randomUUID(),
                        keyHash: digest(key),
                        state: "initializing",
                        entries: {},
                    };
                    await files.write(INDEX, JSON.stringify(manifest));
                    const result = await this.options.backend.set(
                        { profileId: manifest.profileId, keyVersion: manifest.keyVersion },
                        key,
                        AbortSignal.timeout(5000),
                    );
                    if (result.status !== "ok") fail(result.status);
                } else manifest = parseManifest(wire);
                if (
                    recovery &&
                    (manifest.profileId !== recovery.profileId ||
                        manifest.keyVersion !== recovery.next.keyVersion ||
                        manifest.keyHash !== recovery.next.keyHash ||
                        manifest.state !== "active")
                )
                    fail("initialization-conflict");
                const result = await this.options.backend.get(
                    { profileId: manifest.profileId, keyVersion: manifest.keyVersion },
                    AbortSignal.timeout(5000),
                );
                if (result.status !== "ok") fail(result.status === "missing" ? "key-missing" : result.status);
                key?.fill(0);
                key = result.key;
                if (key.length !== 32 || digest(key) !== manifest.keyHash) fail("key-conflict");
                if (manifest.state === "initializing") {
                    manifest.state = "active";
                    await files.write(INDEX, JSON.stringify(manifest));
                }
                manifest = await recover(files, manifest, key);
                return await run(new CredentialTransaction(files, manifest, key));
            } finally {
                key?.fill(0);
            }
        });
    }

    /**
     * The credential transaction and explicit initialization recovery reuse only the same profile lock and bounded file
     * session, and do not acquire the device lock nested; all exceptions continue to propagate after resources are
     * released, and the caller has no chance to automatically replay a business function, system write, or unknown
     * file publication.
     */
    private async withLockedFiles<T>(run: (root: VaultFiles, files: VaultFiles) => Promise<T>): Promise<T> {
        const root = await VaultFiles.acquire(this.directory);
        let release: (() => Promise<void>) | undefined;
        let files: VaultFiles | undefined;
        try {
            release = await lockfile.lock(this.directory, {
                realpath: false,
                retries: 0,
                ...(process.platform === "win32" ? { lockfilePath: join(this.directory, ".device.lock") } : {}),
            });
            files = await VaultFiles.acquire(join(this.directory, "vault"));
            return await run(root, files);
        } finally {
            try {
                await files?.close();
            } finally {
                try {
                    await release?.();
                } finally {
                    await root.close();
                }
            }
        }
    }
}
