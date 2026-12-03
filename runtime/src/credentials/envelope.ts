/**
 * Credential sealing uses only standard AES256GCM and contract canonical bytes to protect an in-memory JSON payload,
 * and the caller must independently provide the expected identity; this module does not read profiles, store master
 * keys, or equate algorithm unit tests with system vault acceptance.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { canonicalBytes, validateSchema, type JsonValue } from "@veriq/contracts";
import type { SecretReference } from "./store.ts";
import type { VaultKeyScope } from "./backend.ts";

const PAYLOAD_LIMIT = 1024 * 1024;
const ENVELOPE_LIMIT = 2 * PAYLOAD_LIMIT;
const ALGORITHM = "AES-256-GCM";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,159}$/;

/**
 * Device binding keeps the existing control source, workspace, and executor subject, and adds a credential generation
 * identifier maintained by the persistence layer; the generation must not be obtained automatically from unverified
 * ciphertext, and a rotation candidate is additionally bound to the original idempotent request identifier to preserve
 * the crash-recovery relationship.
 */
type DeviceReference = {
    server: string;
    workspaceId: string;
    runnerId: string;
    generation: string;
};

/**
 * The envelope binding is independently provided by the reader with the expected profile, key version, and purpose;
 * business contains the complete four-part reference, and device and rotation keep the explicit subject and generation;
 * this distinction forbids using a file name, the latest version, or an identity a ciphertext reports about itself as
 * the basis for decryption authorization.
 */
export type EnvelopeBinding = VaultKeyScope &
    (
        | { purpose: "business"; reference: SecretReference }
        | { purpose: "device"; reference: DeviceReference }
        | { purpose: "rotation"; reference: DeviceReference & { clientRequestId: string } }
    );

/**
 * A sealing error exposes only a fixed English code and carries no payload, key, raw encryption error, or its cause
 * chain, and authentication failure and missing keep different semantics; the caller can map these codes directly but
 * cannot use them to automatically generate a replacement key or retry a commit.
 */
export class VaultError extends Error {
    constructor(
        readonly code:
            | "VAULT_INVALID_KEY"
            | "VAULT_INVALID_BINDING"
            | "VAULT_INVALID_PAYLOAD"
            | "VAULT_PAYLOAD_LIMIT"
            | "VAULT_ENVELOPE_LIMIT"
            | "VAULT_INVALID_ENVELOPE"
            | "VAULT_BINDING_MISMATCH"
            | "VAULT_AUTHENTICATION_FAILED"
            | "VAULT_ENCRYPTION_FAILED",
    ) {
        super(code);
        this.name = "VaultError";
    }
}

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, names: string[]) {
    return Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}

function identifier(value: unknown) {
    return typeof value === "string" && UUID.test(value);
}

/**
 * The authentication context first checks the bounded fields and subject shape before handing to the existing canonical
 * serializer, rejecting missing items, extra fields, and an invalid control source; generating the canonical bytes also
 * obtains an independent snapshot, preventing the caller from later modifying the original object and changing the
 * chosen authentication input.
 */
function checkedBinding(value: unknown): EnvelopeBinding {
    try {
        if (
            !record(value) ||
            !exact(value, ["profileId", "keyVersion", "purpose", "reference"]) ||
            !identifier(value.profileId) ||
            !identifier(value.keyVersion) ||
            !record(value.reference)
        )
            throw new Error();
        const ref = value.reference;
        if (value.purpose === "business") {
            if (
                !exact(ref, ["issuerId", "workspaceId", "secretRef", "versionId"]) ||
                typeof ref.issuerId !== "string" ||
                !NAME.test(ref.issuerId) ||
                typeof ref.secretRef !== "string" ||
                !NAME.test(ref.secretRef) ||
                !identifier(ref.workspaceId) ||
                !identifier(ref.versionId)
            )
                throw new Error();
        } else if (value.purpose === "device" || value.purpose === "rotation") {
            const fields = ["server", "workspaceId", "runnerId", "generation"];
            if (value.purpose === "rotation") fields.push("clientRequestId");
            if (
                !exact(ref, fields) ||
                !identifier(ref.workspaceId) ||
                !identifier(ref.runnerId) ||
                !identifier(ref.generation) ||
                (value.purpose === "rotation" && !identifier(ref.clientRequestId)) ||
                typeof ref.server !== "string" ||
                ref.server.length > 2048
            )
                throw new Error();
            const url = new URL(ref.server);
            if (
                url.origin !== ref.server ||
                url.username ||
                url.password ||
                !(
                    url.protocol === "https:" ||
                    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
                )
            )
                throw new Error();
        } else throw new Error();
        return JSON.parse(Buffer.from(canonicalBytes(value)).toString("utf8")) as EnvelopeBinding;
    } catch {
        throw new VaultError("VAULT_INVALID_BINDING");
    }
}

function checkedKey(key: Buffer) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new VaultError("VAULT_INVALID_KEY");
}

function metadata(binding: EnvelopeBinding) {
    return { version: 1, algorithm: ALGORITHM, binding };
}

/**
 * The payload first rejects values that are not portable under the existing contract, then uses shared canonical bytes
 * to compute the real UTF8 size, and cannot truncate by character count or silently drop fields; the error keeps only
 * the fixed classification and does not forward validator diagnostics containing business values.
 */
function payload(value: unknown): Buffer {
    let bytes: Buffer;
    try {
        if (validateSchema("JsonValue", value).length) throw new Error();
        bytes = Buffer.from(canonicalBytes(value));
    } catch {
        throw new VaultError("VAULT_INVALID_PAYLOAD");
    }
    if (bytes.length > PAYLOAD_LIMIT) throw new VaultError("VAULT_PAYLOAD_LIMIT");
    return bytes;
}

/**
 * Each seal uses the system random source to produce a new twelve-byte nonce, uses the complete canonical metadata as
 * additional authenticated data, and fixes a sixteen-byte tag; the return value contains only the public binding and
 * ciphertext, no key, and the size allows for the encoding overhead of the existing one-megabyte payload.
 */
export function sealEnvelope(value: JsonValue, expected: EnvelopeBinding, key: Buffer): string {
    checkedKey(key);
    const binding = checkedBinding(expected);
    const bytes = payload(value);
    try {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
        cipher.setAAD(canonicalBytes(metadata(binding)));
        const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
        const wire = JSON.stringify({
            ...metadata(binding),
            iv: iv.toString("base64url"),
            tag: cipher.getAuthTag().toString("base64url"),
            ciphertext: ciphertext.toString("base64url"),
        });
        if (Buffer.byteLength(wire) > ENVELOPE_LIMIT) throw new VaultError("VAULT_ENVELOPE_LIMIT");
        return wire;
    } catch (error) {
        if (error instanceof VaultError) throw error;
        throw new VaultError("VAULT_ENCRYPTION_FAILED");
    }
}

/**
 * External encoding must be canonical base64url without padding, and decoding re-encodes and checks the remaining bits
 * and fixed length, preventing a lenient system decoder from accepting multiple text representations; the ciphertext
 * size is separately checked by the caller with a unified upper bound before decryption.
 */
function decode(value: unknown, length?: number): Buffer {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new VaultError("VAULT_INVALID_ENVELOPE");
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value || (length !== undefined && bytes.length !== length))
        throw new VaultError("VAULT_INVALID_ENVELOPE");
    return bytes;
}

/**
 * Unsealing first bounds the input bytes and validates the complete bounded structure, then compares the file binding
 * with the caller's expectation byte for byte, and finally performs authenticated decryption; any tampering or wrong
 * key returns no partial plaintext and does not mistake authentication failure for missing credentials.
 */
export function openEnvelope(wire: string, expected: EnvelopeBinding, key: Buffer): JsonValue {
    checkedKey(key);
    const binding = checkedBinding(expected);
    if (typeof wire !== "string") throw new VaultError("VAULT_INVALID_ENVELOPE");
    if (Buffer.byteLength(wire) > ENVELOPE_LIMIT) throw new VaultError("VAULT_ENVELOPE_LIMIT");
    let envelope: Record<string, unknown>;
    let actual: EnvelopeBinding;
    try {
        const parsed: unknown = JSON.parse(wire);
        if (
            !record(parsed) ||
            !exact(parsed, ["version", "algorithm", "binding", "iv", "tag", "ciphertext"]) ||
            parsed.version !== 1 ||
            parsed.algorithm !== ALGORITHM
        )
            throw new Error();
        envelope = parsed;
        actual = checkedBinding(parsed.binding);
    } catch {
        throw new VaultError("VAULT_INVALID_ENVELOPE");
    }
    if (!Buffer.from(canonicalBytes(actual)).equals(Buffer.from(canonicalBytes(binding))))
        throw new VaultError("VAULT_BINDING_MISMATCH");
    const iv = decode(envelope.iv, 12);
    const tag = decode(envelope.tag, 16);
    const ciphertext = decode(envelope.ciphertext);
    if (ciphertext.length > PAYLOAD_LIMIT) throw new VaultError("VAULT_PAYLOAD_LIMIT");
    let plaintext: Buffer;
    try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
        decipher.setAAD(canonicalBytes(metadata(binding)));
        decipher.setAuthTag(tag);
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
        throw new VaultError("VAULT_AUTHENTICATION_FAILED");
    }
    try {
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
        payload(value);
        return value as JsonValue;
    } catch {
        throw new VaultError("VAULT_INVALID_PAYLOAD");
    }
}
