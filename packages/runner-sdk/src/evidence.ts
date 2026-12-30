/**
 * Project execution data into ordinary reports while keeping credential-bearing artifacts in restricted
 * storage. Register protected values before execution emits events, since filtering a later summary
 * cannot recall an earlier disclosure.
 */

import { ProtectedStrings } from "./redaction.mjs";
import type { BrowserContext, Page } from "@playwright/test";
import { validateSchema, type JsonValue } from "@veriq/contracts";
import { mkdir, chmod } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
/**
 * Before starting a protected task, the trusted compilation bridge requires the current SDK to explicitly provide a
 * pre-write evidence policy; old archives are not allowed to launch browser cases merely because they support
 * connected data transfer.
 */
export const datasetEvidencePolicyVersion = 2;
/**
 * A private handle for a captured artifact. Its path is meaningful only to the trusted storage owner.
 * Reports can describe the kind and sensitivity without exposing a local location or the bytes
 * themselves.
 */
export interface RestrictedEvidence {
    kind: "TRACE" | "SCREENSHOT" | "DOWNLOAD";
    sensitivity: "CREDENTIAL_RESTRICTED";
    path: string;
}
/**
 * Scope protected strings to one execution. Use the general redactor for application-controlled JSON
 * and the protocol projection for engine records that require stable identifiers across events.
 */
export class EvidencePolicy {
    constructor(private readonly datasetProtected = false) {}
    private readonly values = new ProtectedStrings();
    /**
     * Register nonempty string values recursively before projecting evidence. Arrays and object values
     * can contain credentials several levels deep. This registration step alone does not sanitize the
     * input object.
     */
    protect(value: JsonValue): void {
        if (typeof value === "string" && value) {
            this.values.add(value);
        } else if (Array.isArray(value))
            value.forEach((v) => {
                this.protect(v);
            });
        else if (value && typeof value === "object")
            Object.values(value).forEach((v) => {
                this.protect(v);
            });
    }
    /**
     * Recursively project dynamic application data. Suppress credential-bearing header and lease fields
     * even if their values were never individually registered, and remove raw location or payload
     * fields from restricted objects.
     */
    readonly redact = (value: JsonValue): JsonValue => {
        if (typeof value === "string") {
            return this.values.redact(value);
        }
        if (Array.isArray(value)) return value.map(this.redact);
        if (value && typeof value === "object") {
            // Keys of dynamic objects may also contain credentials; after a protected value is found, mask the whole
            // object to avoid per-key replacement creating duplicate keys and overwriting data.
            if (this.values.sensitiveKeys(value)) return "[REDACTED]";
            const restricted = value.sensitivity === "CREDENTIAL_RESTRICTED" || value.kind === "download";
            return Object.fromEntries(
                Object.entries(value)
                    .filter(([key]) => !restricted || !["path", "bytes", "body", "buffer", "url"].includes(key))
                    .map(([key, item]) => [
                        key,
                        new RegExp(
                            "^(authorization|proxy-authorization|cookie|set-cookie|cleanupToken|x-veriq-lease" +
                                "-token|x-veriq-fencing-token)$",
                            "iu",
                        ).test(key)
                            ? "[REDACTED]"
                            : this.redact(item),
                    ]),
            );
        }
        return value;
    };
    /**
     * Protocol identifiers and enums in engine records keep their original values; dynamic fields such as expected
     * values and variables are redacted as ordinary evidence to preserve correlation between events.
     */
    readonly redactProtocol = (value: JsonValue): JsonValue => {
        if (Array.isArray(value)) return value.map(this.redactProtocol);
        if (!value || typeof value !== "object") return this.redact(value);
        // Observation windows for dataset tasks report only counts and status; URLs, dialogs, requests, and download
        // names may all be derived by upstream.
        if (this.datasetProtected) {
            const { message, ...safe } = value;
            value = safe;
            if ("errorCode" in value && validateSchema("ProtectedExecutionErrorCode", value.errorCode).length)
                value.errorCode = "EXECUTION_ERROR";
            for (const field of ["requests", "events"]) if (field in value) value[field] = [];
            if ("expected" in value) value.expected = null;
            if ("actual" in value) value.actual = { present: false };
        }
        // Engine-issued identifiers must remain stable across event joins. Keep application-controlled
        // values out of this list, since a matching field bypasses recursive redaction.
        const identifiers = new Set([
            "type",
            "schemaVersion",
            "attemptId",
            "sequence",
            "timestamp",
            "stepId",
            "assertionId",
            "observerId",
            "requestId",
            "id",
            "status",
            "severity",
            "outcome",
            "businessOutcome",
            "cleanupStatus",
            "retrySafety",
            "errorCode",
            "blockedByStepId",
            "blockedByAssertionId",
            "windowMode",
            "kind",
            "sensitivity",
            "method",
            "dialogType",
            "handling",
            "pageKey",
        ]);
        // Retain only a schema-checked sample descriptor in the protected protocol. A field name alone
        // is insufficient proof that an object contains the bounded metadata expected by readers.
        if (this.datasetProtected && value.sample && !validateSchema("HttpDatasetSample", value.sample).length)
            identifiers.add("sample");
        if (this.datasetProtected && value.expectedSource === "PROTECTED_CASE") identifiers.add("expectedSource");
        if (
            this.datasetProtected &&
            value.authentication &&
            !validateSchema("BrowserLoginResultV1", value.authentication).length
        )
            identifiers.add("authentication");
        // A user data object can have keys such as id or status that look like protocol identifiers.
        // Switch to general redaction before walking those subtrees so the structural allowlist cannot
        // leak into them.
        const dynamic = new Set(["expected", "value", "data", "vars", "variables", "headers"]);
        const restricted = value.sensitivity === "CREDENTIAL_RESTRICTED" || value.kind === "download";
        return Object.fromEntries(
            Object.entries(value)
                .filter(([key]) => !restricted || !["path", "bytes", "body", "buffer", "url"].includes(key))
                .map(([key, item]) => [
                    key,
                    identifiers.has(key) ? item : dynamic.has(key) ? this.redact(item) : this.redactProtocol(item),
                ]),
        );
    };
    /**
     * Require the caller's explicit credential-evidence capability before returning the private handle.
     * This check leaves file loading and transfer to the authorized storage path.
     */
    access(evidence: RestrictedEvidence, capability: { credentialEvidence: boolean }): RestrictedEvidence {
        if (!capability.credentialEvidence) throw new Error("CREDENTIAL_EVIDENCE_FORBIDDEN");
        return evidence;
    }
    /**
     * Generate a capture name independent of page titles, URLs and filenames. Reapply the private
     * directory mode even when recursive creation finds an existing directory.
     */
    private async path(directory: string, extension: string): Promise<string> {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await chmod(directory, 0o700);
        return join(directory, `${randomUUID()}.${extension}`);
    }
    /**
     * Capture the current page in a private directory and restrict the completed file before returning
     * its handle. The caller owns page lifetime and cancellation. A screenshot may contain credentials
     * even when the event log has been redacted.
     */
    async screenshot(page: Page, directory: string): Promise<RestrictedEvidence> {
        const path = await this.path(directory, "png");
        await page.screenshot({ path });
        await chmod(path, 0o600);
        return { kind: "SCREENSHOT", sensitivity: "CREDENTIAL_RESTRICTED", path };
    }
    /**
     * Finish the current trace into a private archive. Browser snapshots and network records can expose
     * application state, so the archive remains restricted even when ordinary step evidence is safe to
     * display.
     */
    async stopTrace(context: BrowserContext, directory: string): Promise<RestrictedEvidence> {
        const path = await this.path(directory, "zip");
        await context.tracing.stop({ path });
        await chmod(path, 0o600);
        return { kind: "TRACE", sensitivity: "CREDENTIAL_RESTRICTED", path };
    }
}
