/**
 * This file implements the evidence policy: protects sensitive paths, takes screenshots and stops Trace according to
 * capability: and forbids writing raw local paths into ordinary reports (evidence) (evidence).
 */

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
 * Public interface RestrictedEvidence describes a controlled evidence handle: includes artifact identity and access
 * policy: ordinary reports retain metadata only (RestrictedEvidence).
 */
export interface RestrictedEvidence {
    kind: "TRACE" | "SCREENSHOT" | "DOWNLOAD";
    sensitivity: "CREDENTIAL_RESTRICTED";
    path: string;
}
/**
 * Public class EvidencePolicy manages sensitive value protection and restricted evidence collection: screenshots/Trace
 * are written to mode-0700 directories (EvidencePolicy).
 */
export class EvidencePolicy {
    constructor(private readonly datasetProtected = false) {}
    private readonly values = new Set<string>();
    /**
     * Public method protect registers sensitive strings: redacted during later projection: prevents secrets from
     * entering ordinary events (protect), describing protect's dedicated behavior in evidence.
     */
    protect(value: JsonValue): void {
        if (typeof value === "string" && value) {
            this.values.add(value);
            this.values.add(encodeURIComponent(value));
            this.values.add(Buffer.from(value).toString("base64"));
        } else if (Array.isArray(value))
            value.forEach((v) => {
                this.protect(v);
            });
        else if (value && typeof value === "object")
            Object.values(value).forEach((v) => {
                this.protect(v);
            });
    }
    readonly redact = (value: JsonValue): JsonValue => {
        if (typeof value === "string") {
            let output = value;
            for (const secret of [...this.values].sort((a, b) => b.length - a.length))
                output = output.replaceAll(secret, "[REDACTED]");
            return output;
        }
        if (Array.isArray(value)) return value.map(this.redact);
        if (value && typeof value === "object") {
            // Keys of dynamic objects may also contain credentials; after a protected value is found, mask the whole
            // object to avoid per-key replacement creating duplicate keys and overwriting data.
            if (Object.keys(value).some((key) => [...this.values].some((secret) => key.includes(secret))))
                return "[REDACTED]";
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
        if (this.datasetProtected && value.sample && !validateSchema("HttpDatasetSample", value.sample).length)
            identifiers.add("sample");
        if (this.datasetProtected && value.expectedSource === "PROTECTED_CASE") identifiers.add("expectedSource");
        if (
            this.datasetProtected &&
            value.authentication &&
            !validateSchema("BrowserSsoResultV1", value.authentication).length
        )
            identifiers.add("authentication");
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
     * Public method access allows reading restricted evidence when the credentialEvidence capability is present:
     * otherwise refuses to return raw bytes or paths.
     */
    access(evidence: RestrictedEvidence, capability: { credentialEvidence: boolean }): RestrictedEvidence {
        if (!capability.credentialEvidence) throw new Error("CREDENTIAL_EVIDENCE_FORBIDDEN");
        return evidence;
    }
    private async path(directory: string, extension: string): Promise<string> {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await chmod(directory, 0o700);
        return join(directory, `${randomUUID()}.${extension}`);
    }
    /**
     * Public method screenshot takes a screenshot into the restricted directory while the page is not closed:
     * returns RestrictedEvidence: no screenshot after cancellation.
     */
    async screenshot(page: Page, directory: string): Promise<RestrictedEvidence> {
        const path = await this.path(directory, "png");
        await page.screenshot({ path });
        await chmod(path, 0o600);
        return { kind: "SCREENSHOT", sensitivity: "CREDENTIAL_RESTRICTED", path };
    }
    /**
     * Public method stopTrace stops the browser context Trace and saves it to the restricted directory: for
     * authorized operators to view locally: does not upload to public services (stopTrace).
     */
    async stopTrace(context: BrowserContext, directory: string): Promise<RestrictedEvidence> {
        const path = await this.path(directory, "zip");
        await context.tracing.stop({ path });
        await chmod(path, 0o600);
        return { kind: "TRACE", sensitivity: "CREDENTIAL_RESTRICTED", path };
    }
}
