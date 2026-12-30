import { ProtectedStrings } from "@veriq/runner-sdk/redaction";
import type { BrowserContext } from "@playwright/test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const restricted =
    // Trace records use both direct properties and name/value pairs for headers and cookies. Apply the same
    // case-insensitive credential vocabulary to both representations.
    new RegExp(
        "^(?:proxy-authorization|authorization|cookie|cookies|set-cookie|password|secret|client_secret|token" +
            "|access_token|refresh_token|api[-_]?key|x-api-key|cleanupToken|x-veriq-.*-token)$",
        "iu",
    );
// These structural keys can coincide with a registered protected string. Exempt them only from
// top-level key matching. Their values and all nested payloads still require sanitization.
const traceKeys = new Set([
    "type",
    "version",
    "callId",
    "startTime",
    "endTime",
    "method",
    "params",
    "result",
    "snapshot",
    "time",
    "class",
    "pageId",
    "error",
    "metadata",
]);
const mask = "[REDACTED]";

/**
 * Only the sanitized archive is eligible for Supervisor collection.
 */
export class Capture {
    private readonly context: BrowserContext;
    private readonly values = new ProtectedStrings();
    private started = false;
    private stopped = false;
    private readonly path = resolve("tmp/recording.zip");

    /**
     * Keep the recording and protected-value registry scoped to the browser context of one attempt.
     * Reusing a collector across attempts would mix their tracing state and secret inventories.
     */
    constructor(context: BrowserContext) {
        this.context = context;
    }

    /**
     * Register strings that must be removed wherever they reappear in evidence. For browser storage
     * state, extract cookie and local storage values without marking every origin and metadata field as
     * a secret.
     */
    protect(value: unknown): void {
        if (typeof value === "string" && value) {
            this.values.add(value);
        } else if (value && typeof value === "object") {
            if (
                "cookies" in value &&
                Array.isArray(value.cookies) &&
                "origins" in value &&
                Array.isArray(value.origins)
            ) {
                for (const cookie of value.cookies) this.protect(cookie.value);
                for (const origin of value.origins)
                    for (const item of origin.localStorage ?? []) this.protect(item.value);
            } else for (const item of Object.values(value)) this.protect(item);
        }
    }

    /**
     * Begin at most one active recording and never restart a stopped collector. Source files remain
     * outside the trace even when snapshots and screenshots are enabled.
     */
    async start() {
        if (this.started || this.stopped) return;
        try {
            await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
            this.started = true;
        } catch {
            // Missing evidence is independent of the business outcome.
        }
    }

    /**
     * Finalize once and capture the current cookie values before writing the temporary trace. If cookie
     * inspection or finalization fails, publication must report missing evidence.
     */
    async stop() {
        if (this.stopped) return;
        if (!this.started) await this.start();
        this.stopped = true;
        try {
            this.protect((await this.context.cookies()).map((c) => c.value));
            await this.context.tracing.stop({ path: this.path });
        } catch {
            this.started = false;
        }
    }

    /**
     * Walk parsed records before serialization. A secret in a property name cannot be removed by
     * masking the corresponding value. Suppress that nested object or reject the entire trace when its
     * structural record would be invalid.
     */
    private clean(value: unknown, fixed?: ReadonlySet<string>): unknown {
        if (typeof value === "string") {
            // Mask known query parameters even if their values were never registered. Then apply the
            // protected-string registry to the rest of the text, including values copied to other
            // fields.
            const text = value.replace(
                /([?&](?:token|access_token|api_key|key|password|secret)=)[^&\s]*/giu,
                "$1" + mask,
            );
            return this.values.redact(text);
        }
        if (!value || typeof value !== "object") return value;
        if (Array.isArray(value)) return value.map((v) => this.clean(v));
        if (this.values.sensitiveKeys(value, fixed)) {
            if (fixed) throw Error("UNSAFE_TRACE_RECORD");
            return mask;
        }
        const named = "name" in value && typeof value.name === "string" && restricted.test(value.name);
        return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [
                k,
                restricted.test(k) || (named && k === "value") ? mask : this.clean(v),
            ]),
        );
    }

    /**
     * Build the supervisor-visible archive only after recording has finished. Return false on an unsafe
     * record, malformed archive or filesystem failure. Attempt to remove the raw trace even when
     * publication fails.
     */
    async publish(result?: unknown) {
        try {
            if (!this.started || !this.stopped) return false;
            const files = unzipSync(await readFile(this.path));
            for (const [name, bytes] of Object.entries(files)) {
                if (/\.(trace|network|stacks)$/u.test(name)) {
                    files[name] = strToU8(
                        strFromU8(bytes)
                            .split("\n")
                            .map((line) => (line ? JSON.stringify(this.clean(JSON.parse(line), traceKeys)) : ""))
                            .join("\n"),
                    );
                } else if (name.startsWith("resources/")) {
                    const text = strFromU8(bytes);
                    let value: unknown;
                    try {
                        value = JSON.parse(text);
                    } catch (error) {
                        if (!(error instanceof SyntaxError)) throw error;
                        // An unstructured resource may contain binary data. If its decoded text needs
                        // redaction, discard the resource rather than writing a modified byte sequence
                        // under the original name.
                        if (this.clean(text) !== text) delete files[name];
                        continue;
                    }
                    // Re-encode even unchanged objects. Duplicate keys discarded by JSON.parse
                    // can otherwise retain protected bytes in the original resource.
                    files[name] = strToU8(JSON.stringify(this.clean(value)));
                }
            }
            // The detailed case result can include values absent from the summary sent over IPC. Run it
            // through the same protection rules before adding it to the trace archive.
            if (result) files["resources/veriq-case-result.json"] = strToU8(JSON.stringify(this.clean(result)));
            // Create the final slot exclusively. A collector retry cannot replace evidence that an
            // earlier publication may already have announced.
            await writeFile(resolve("evidence/trace.zip"), zipSync(files, { level: 1 }), {
                mode: 0o600,
                flag: "wx",
            });
            return true;
        } catch {
            return false;
        } finally {
            await unlink(this.path).catch(() => {});
        }
    }
}
