/**
 * Byte and count limits for employee attachment uploads.
 */
export const attachmentFileBytes = 10 * 1024 * 1024;
export const attachmentNameCharacters = 255;
export const attachmentBatchCount = 10;

/**
 * Allow standard Base64 expansion and the ordinary fields in the JSON request.
 */
export function attachmentBodyBytes(count: number) {
    return count * (4 * Math.ceil(attachmentFileBytes / 3)) + 256 * 1024;
}
