/**
 * This file provides local storage and resolution of Attempt-pinned credentials: keys are looked up by immutable
 * version, with no fallback to the latest version and no cross-workspace reads (store/INVALID_SECRET_REFERENCE).
 */

import { requireDefined } from "@veriq/contracts/required";
import type { JsonValue } from "@veriq/contracts";
import { validateSchema } from "@veriq/contracts";
import { readPrivate, updatePrivate } from "../host/private-files.ts";
import { CredentialProfile, type CredentialOptions } from "./profile.ts";
/**
 * The public type SecretReference pins issuer/workspace/secretRef/versionId. All four parts are required. It prevents
 * ambiguous resolution to the wrong key.
 */
export type SecretReference = {
    issuerId: string;
    workspaceId: string;
    secretRef: string;
    versionId: string;
};
/**
 * The public type SecretValue is the contract JsonValue: it represents a key payload in the local vault and must not be
 * written to logs (SecretValue/INVALID_SECRET_REFERENCE).
 */
export type SecretValue = JsonValue;
function key(ref: SecretReference) {
    if (
        !/^[A-Za-z_][A-Za-z0-9_-]{0,159}$/.test(ref.issuerId) ||
        !/^[A-Za-z_][A-Za-z0-9_-]{0,159}$/.test(ref.secretRef) ||
        ![ref.workspaceId, ref.versionId].every((v) => /^[0-9a-f-]{36}$/i.test(v))
    )
        throw new Error("INVALID_SECRET_REFERENCE");
    return JSON.stringify([ref.issuerId, ref.workspaceId, ref.secretRef, ref.versionId]);
}
/**
 * SecretStore uses the same profile transaction in an explicit credential context to protect the ciphertext of each
 * complete reference, and locking, authentication, and missing keys keep separate errors; the existing no-context
 * branch is for the left development contract and migration source reads, and the installation entry must inject a
 * system backend verified against the inventory.
 */
export class SecretStore {
    private profile?: CredentialProfile;
    constructor(
        readonly directory: string,
        options?: CredentialOptions,
    ) {
        if (options) this.profile = new CredentialProfile(directory, options);
    }
    /**
     * The public method set validates the JsonValue and then writes the local key table by pinned reference,
     * overwriting the old value of the same reference (set/INVALID_SECRET_VALUE).
     */
    async set(ref: SecretReference, value: SecretValue) {
        if (validateSchema("JsonValue", value).length) throw new Error("INVALID_SECRET_VALUE");
        key(ref);
        if (this.profile) return this.profile.transaction((tx) => tx.set(ref, value));
        await updatePrivate<Record<string, JsonValue>>(this.directory, "local-secrets.json", (old) => ({
            ...old,
            [key(ref)]: value,
        }));
    }
    /**
     * The public method remove deletes the local key for the specified pinned reference without affecting other version
     * entries (remove/LOCAL_CREDENTIAL_MISSING).
     */
    async remove(ref: SecretReference) {
        key(ref);
        if (this.profile) return this.profile.transaction((tx) => tx.removeBusiness(ref));
        await updatePrivate<Record<string, JsonValue>>(this.directory, "local-secrets.json", (old) => {
            const next = old ?? {};
            delete next[key(ref)];
            return next;
        });
    }
    /**
     * The public method clear clears the local key table for resetting a development directory; it does not affect the
     * trust root or other private configuration (clear/LOCAL_CREDENTIAL_MISSING).
     */
    async clear() {
        if (this.profile) return this.profile.transaction((tx) => tx.removeBusiness());
        await updatePrivate<Record<string, JsonValue>>(this.directory, "local-secrets.json", () => ({}));
    }
    /**
     * The public method resolve reads the key by the complete pinned reference; when missing it throws
     * LOCAL_CREDENTIAL_MISSING and never falls back to the latest version.
     */
    async resolve(ref: SecretReference): Promise<SecretValue> {
        const pin = key(ref);
        if (this.profile) return this.profile.transaction((tx) => tx.resolve(ref));
        try {
            const data = await readPrivate<Record<string, JsonValue>>(this.directory, "local-secrets.json");
            if (!Object.hasOwn(data, pin)) throw new Error();
            return requireDefined(data[pin]);
        } catch {
            throw new Error("LOCAL_CREDENTIAL_MISSING");
        }
    }
}
/**
 * The public class SecretResolver authorizes key lookup within the Attempt's pinned set; a reference outside the
 * issuer/workspace/version table fails.
 */
export class SecretResolver {
    constructor(private store: SecretStore) {}
    /**
     * The public method resolve validates that the reference falls within the Attempt's secretVersions pin table and
     * only then delegates to SecretStore to fetch the value, preventing cross-scope secret reads.
     */
    async resolve(
        ref: SecretReference,
        attempt: {
            issuerId: string;
            workspaceId: string;
            secretVersions: { secretRef: string; versionId: string }[];
        },
    ): Promise<SecretValue> {
        if (
            ref.issuerId !== attempt.issuerId ||
            ref.workspaceId !== attempt.workspaceId ||
            !attempt.secretVersions.some((p) => p.secretRef === ref.secretRef && p.versionId === ref.versionId)
        )
            throw new Error("CREDENTIAL_SCOPE_MISMATCH");
        return this.store.resolve(ref);
    }
}
