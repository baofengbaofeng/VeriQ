/**
 * Convert a selected file for a JSON upload in bounded chunks after checking the caller's lifetime.
 */
export async function fileBase64(file: File, signal?: AbortSignal) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal?.throwIfAborted();
    const parts: string[] = [];
    for (let index = 0; index < bytes.length; index += 0x4000) {
        parts.push(String.fromCharCode(...bytes.subarray(index, index + 0x4000)));
    }
    return btoa(parts.join(""));
}
