/**
 * This file wraps the control-plane transport carrying the device token and fencing token: it enforces same-origin
 * path validation, bounds binary body size, and verifies the content sha256 after download completes.
 */
import { diagnosticFetch } from "../diagnostics/log.ts";
import { createHash } from "node:crypto";
import { RuntimeError } from "./enrollment.ts";
import type { DeviceSession } from "./credentials.ts";
import { validateSchema, type PlatformComponents } from "@veriq/contracts";
type S = PlatformComponents["schemas"];
/**
 * The public type Claim is the platform ClaimDTO, containing attempt, lease token, fencing token, and expiry time,
 * shared by the execution path and the heartbeat.
 */
export type Claim = S["ClaimDTO"];
/**
 * The public type Proof extracts only leaseToken and fencingToken, used for Attempt-level authorization headers during
 * evidence upload and content download.
 */
export type Proof = Pick<Claim, "leaseToken" | "fencingToken">;
/**
 * The public class AgentClient issues control-plane requests through DeviceSession, enforces a same-origin path, and
 * attaches the lease and fencing headers on the binary channel.
 */
export class AgentClient {
    constructor(readonly session: DeviceSession) {}
    /**
     * The public method request issues a JSON control request in the device credential queue, and the path must fall
     * within the registered control Origin (withCredential/CONTROL_ORIGIN_MISMATCH).
     */
    request<T>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
        return this.session.withCredential((config) =>
            this.session.client.request<T>(path, method, body, config.deviceToken, signal),
        );
    }
    private path(path: string): string {
        const url = new URL(path, this.session.client.server);
        if (
            url.origin !== this.session.client.server ||
            url.username ||
            url.password ||
            url.hash ||
            path.startsWith("//") ||
            (!path.startsWith("/") && !/^https?:\/\//.test(path))
        )
            throw new Error("CONTROL_ORIGIN_MISMATCH");
        return url.href;
    }
    /**
     * The public method binary reads and writes bounded binary content with the lease and fencing headers, forbids
     * redirects and cookies, and cancels the streaming read when the limit is exceeded (binary/CHUNK_TOO_LARGE).
     */
    async binary(
        path: string,
        proof: Proof,
        signal: AbortSignal,
        bytes?: Uint8Array,
        selection?: S["StaticDatasetSelection"] | S["HttpDatasetSelection"],
    ): Promise<Uint8Array> {
        const url = this.path(path);
        if (bytes && bytes.length > 1024 * 1024) throw new Error("CHUNK_TOO_LARGE");
        return this.session.withCredential(async (config) => {
            const response = await diagnosticFetch(fetch, "runtime.control_binary", url, {
                method: selection ? "POST" : bytes ? "PUT" : "GET",
                redirect: "error",
                credentials: "omit",
                signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                headers: {
                    Authorization: `Bearer ${config.deviceToken}`,
                    "X-VeriQ-Lease-Token": proof.leaseToken,
                    "X-VeriQ-Fencing-Token": String(proof.fencingToken),
                    ...(selection
                        ? { "Content-Type": "application/json" }
                        : bytes
                          ? { "Content-Type": "application/octet-stream" }
                          : {}),
                },
                ...(selection ? { body: JSON.stringify(selection) } : bytes ? { body: Buffer.from(bytes) } : {}),
            });
            const live = !!selection && "parameters" in selection;
            const reader = response.body?.getReader();
            const parts: Uint8Array[] = [];
            let size = 0;
            if (reader)
                while (true) {
                    const next = await reader.read();
                    if (next.done) break;
                    size += next.value.length;
                    if (size > (bytes || !response.ok ? 65536 : (live ? 3 : selection ? 16 : 32) * 1024 * 1024)) {
                        await reader.cancel();
                        throw new Error("CONTENT_LIMIT");
                    }
                    parts.push(next.value);
                }
            if (live && !response.ok) {
                let code = "DATASET_READ_ERROR";
                try {
                    const value = JSON.parse(Buffer.concat(parts).toString("utf8")).code;
                    if (!validateSchema("ProtectedExecutionErrorCode", value).length) code = value;
                } catch {
                    // When the control plane returns a reverse-proxy error page, deliver only the fixed classification;
                    // neither the response body nor the exception message may propagate into the execution report.
                }
                throw new Error(code);
            }
            if (!response.ok) throw new RuntimeError("CONTROL_REQUEST_FAILED", response.status);
            return Buffer.concat(parts);
        });
    }
    /**
     * The public method download fetches the content and then forcibly compares the sha256, failing immediately on a
     * mismatch so that a corrupted or swapped job member cannot enter execution (download/CONTENT_HASH_MISMATCH).
     */
    async download(path: string, hash: string, proof: Proof, signal: AbortSignal): Promise<Uint8Array> {
        const bytes = await this.binary(path, proof, signal);
        if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("CONTENT_HASH_MISMATCH");
        return bytes;
    }
}
