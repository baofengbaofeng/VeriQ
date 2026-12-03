/**
 * This file provides a local development credential provider: resolves secrets by Attempt-pinned version: does not
 * pretend to be a production vault implementation (local/DUPLICATE_LOCAL_CREDENTIAL).
 */

import type { JsonValue } from "@veriq/contracts";
import type { CredentialProvider } from "../register-case.js";
type Reference = { workspaceId: string; secretRef: string; versionId: string };
/**
 * Public class LocalCredentialProvider wraps the local SecretResolver: for development execution to resolve pinned
 * secrets.
 */
export class LocalCredentialProvider implements CredentialProvider {
    private readonly records = new Map<string, JsonValue>();
    constructor(records: (Reference & { value: JsonValue })[]) {
        for (const record of records) {
            const key = this.key(record);
            if (this.records.has(key)) throw new Error("DUPLICATE_LOCAL_CREDENTIAL");
            this.records.set(key, structuredClone(record.value));
        }
    }
    private key(reference: Reference): string {
        return JSON.stringify([reference.workspaceId, reference.secretRef, reference.versionId]);
    }
    /**
     * Public method resolve resolves local secrets by pinned reference: ignores side-channel caches other than signal:
     * missing fails (resolve/CANCELLED).
     */
    async resolve(reference: Reference, signal: AbortSignal): Promise<JsonValue> {
        if (signal.aborted) throw new Error("CANCELLED");
        const value = this.records.get(this.key(reference));
        if (value === undefined) throw new Error("LOCAL_CREDENTIAL_REQUIRED");
        return structuredClone(value);
    }
}
