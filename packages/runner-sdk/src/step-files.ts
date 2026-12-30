import { createHash } from "node:crypto";

// A full 384 KiB binary part occupies exactly 524,288 Base64 characters. The response length check and
// the byte offsets below must agree with the transport's part size.
const partSize = 384 * 1024;
/**
 * Describe the immutable library or step-local version selected by the execution plan. The display name
 * is metadata for the browser file chooser and never a filesystem lookup key.
 */
type Version = { versionId: string; name: string; mediaType: string; sizeBytes: number; sha256: string };
/**
 * Fetch a numbered part through the attempt's authorized transport. The response stays untyped until
 * its part number and encoded size have been checked.
 */
type Read = (version: string, parameters: object, signal: AbortSignal, part: number) => Promise<unknown>;

// Each managed attempt receives only the versions pinned in its execution context.
// Never resolve an editor value against the worker's filesystem.
/**
 * Create an attempt-local resolver that returns verified Playwright file payloads in caller order. Keep
 * the manifest and cache together for this attempt only. Consumers should treat the returned shared
 * buffers as immutable.
 */
export function stepFiles(manifest: Record<string, Version>, read: Read) {
    const verified = new Map<string, Buffer>();
    return async (paths: string[], signal: AbortSignal = new AbortController().signal) => {
        if (!paths.length || paths.length > 10) throw Error("INVALID_STEP_FILES");
        const files = [];
        for (const path of paths) {
            signal.throwIfAborted();
            // Allow only explicit manifest entries. A logical path that happens to name an inherited
            // object property must fail just like any other missing version.
            const file = Object.hasOwn(manifest, path) ? manifest[path] : undefined;
            if (
                !file ||
                !Number.isSafeInteger(file.sizeBytes) ||
                file.sizeBytes < 1 ||
                file.sizeBytes > 10 * 1024 * 1024 ||
                !file.name ||
                /[/\\\p{Cc}]/u.test(file.name) ||
                !file.versionId
            )
                throw Error("STEP_FILE_UNAVAILABLE");
            const { name, mediaType: mimeType, versionId, sizeBytes, sha256 } = file;
            // Multiple logical references can share a pinned version. Key reuse by immutable version ID
            // avoids transferring the same bytes repeatedly without resolving a new version
            // mid-attempt.
            let buffer = verified.get(versionId);
            if (!buffer) {
                // Bound distinct cached versions across every call to this resolver. Limiting only the
                // number of files in one step would still allow later steps to grow the cache without
                // bound.
                if (verified.size >= 10) throw Error("INVALID_STEP_FILES");
                buffer = Buffer.alloc(sizeBytes);
                for (let offset = 0, part = 0; offset < sizeBytes; offset += partSize, part++) {
                    // Read serially into the pre-sized buffer. A cancelled read or a response for
                    // another part must be rejected before it can alter the next byte range.
                    const result = (await read(versionId, {}, signal, part)) as { part: number; dataBase64: string };
                    signal.throwIfAborted();
                    if (
                        result?.part !== part ||
                        typeof result.dataBase64 !== "string" ||
                        result.dataBase64.length > 524288
                    )
                        throw Error("STEP_FILE_UNAVAILABLE");
                    const chunk = Buffer.from(result.dataBase64, "base64");
                    // Only the final part may be shorter than the transfer size. A short interior part
                    // would leave a zero-filled hole even if every subsequent part arrived in order.
                    if (chunk.length !== Math.min(partSize, sizeBytes - offset)) throw Error("INVALID_STEP_FILE_PART");
                    chunk.copy(buffer, offset);
                }
                // Verify the assembled bytes before admitting the buffer to the shared cache. A failed
                // or interrupted transfer therefore cannot poison a later lookup of the same version.
                if (createHash("sha256").update(buffer).digest("hex") !== sha256)
                    throw Error("STEP_FILE_DIGEST_MISMATCH");
                verified.set(versionId, buffer);
            }
            files.push({ name, mimeType, buffer });
        }
        return files;
    };
}
