import { createHash } from "node:crypto";

const partSize = 384 * 1024;
type Version = { versionId: string; name: string; mediaType: string; sizeBytes: number; sha256: string };
type Read = (version: string, parameters: object, signal: AbortSignal, part: number) => Promise<unknown>;

// Each managed attempt receives only the versions pinned in its execution context.
// Never resolve an editor value against the worker's filesystem.
export function stepFiles(manifest: Record<string, Version>, read: Read) {
    const verified = new Map<string, Buffer>();
    return async (paths: string[], signal: AbortSignal = new AbortController().signal) => {
        if (!paths.length || paths.length > 10) throw Error("INVALID_STEP_FILES");
        const files = [];
        for (const path of paths) {
            signal.throwIfAborted();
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
            let buffer = verified.get(versionId);
            if (!buffer) {
                if (verified.size >= 10) throw Error("INVALID_STEP_FILES");
                buffer = Buffer.alloc(sizeBytes);
                for (let offset = 0, part = 0; offset < sizeBytes; offset += partSize, part++) {
                    const result = (await read(versionId, {}, signal, part)) as { part: number; dataBase64: string };
                    signal.throwIfAborted();
                    if (
                        result?.part !== part ||
                        typeof result.dataBase64 !== "string" ||
                        result.dataBase64.length > 524288
                    )
                        throw Error("STEP_FILE_UNAVAILABLE");
                    const chunk = Buffer.from(result.dataBase64, "base64");
                    if (chunk.length !== Math.min(partSize, sizeBytes - offset)) throw Error("INVALID_STEP_FILE_PART");
                    chunk.copy(buffer, offset);
                }
                if (createHash("sha256").update(buffer).digest("hex") !== sha256)
                    throw Error("STEP_FILE_DIGEST_MISMATCH");
                verified.set(versionId, buffer);
            }
            files.push({ name, mimeType, buffer });
        }
        return files;
    };
}
