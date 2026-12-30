import { attachmentFileBytes } from "@veriq/contracts";
import { tx } from "../i18n/locale";
import { ApiError, request } from "./api";

// Base64 expands each raw chunk by a third. Even with metadata each PUT fits below a 1 MiB gateway limit.
const chunkBytes = 512 * 1024;
// The same byte staging protocol serves different business operations. Preserve the selected purpose on
// every chunk so the server can enforce the corresponding reference policy.
type Purpose = "ASSISTANT" | "DEFECT" | "REQUIREMENT" | "STEP_FILE";
type ChunkReceipt = { uploadId: string; receivedBytes: number; complete: boolean };

/**
 * The public schemas also accept older inline requests. Browser and desktop forms only submit references.
 */
export type AttachmentReference<T> = Extract<T, { uploadId: string; sha256: string }>;

// Limit the number of arguments passed to fromCharCode independently of the transport chunk size.
function base64(bytes: Uint8Array) {
    const parts: string[] = [];
    for (let index = 0; index < bytes.length; index += 0x4000) {
        parts.push(String.fromCharCode(...bytes.subarray(index, index + 0x4000)));
    }
    return btoa(parts.join(""));
}

/**
 * Upload one original in order through the authenticated Web or desktop transport. Callers await one file
 * at a time, so Web Crypto needs at most one file in memory to hash the exact bytes sent to the server.
 * Only the final receipt permits a reference to enter a business request.
 */
export async function uploadAttachment(workspaceId: string, purpose: Purpose, file: File, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!file.size || file.size > attachmentFileBytes)
        throw new Error(tx("Each file must be nonempty and no larger than 10 MiB."));
    // Read and digest the same byte array used for chunking. Re-encoding text or hashing the Base64
    // representation would make the final reference disagree with the stored bytes.
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal?.throwIfAborted();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    // Allocate one identity per file outside the chunk loop. Offset replays must address the same
    // upload even when a response is lost after the server accepted the chunk.
    const uploadId = crypto.randomUUID();
    const path = `/workspaces/${encodeURIComponent(workspaceId)}/attachment-uploads/${uploadId}`;
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        signal?.throwIfAborted();
        const chunk = bytes.subarray(offset, offset + chunkBytes);
        const input = { purpose, sizeBytes: bytes.length, offset, dataBase64: base64(chunk) };
        // The server accepts an exact replay at the same offset. Retry one lost response without replacing
        // the upload or resending previous chunks. Leave business failures and cancellation to the caller.
        const send = () => request<ChunkReceipt>(path, "PUT", input, signal);
        const receipt = await send().catch((error: unknown) => {
            signal?.throwIfAborted();
            if (error instanceof TypeError || (error instanceof ApiError && [408, 502, 504].includes(error.status)))
                return send();
            throw error;
        });
        signal?.throwIfAborted();
        // The receipt acknowledges a contiguous byte count. Require an exact offset and final flag on
        // every response so a stale acknowledgement or premature completion cannot skip bytes.
        const end = offset + chunk.length;
        if (
            receipt?.uploadId !== uploadId ||
            receipt.receivedBytes !== end ||
            receipt.complete !== (end === bytes.length)
        )
            throw new Error(tx("Unable to complete the request. Try again."));
    }
    return { name: file.name, uploadId, sha256 };
}
