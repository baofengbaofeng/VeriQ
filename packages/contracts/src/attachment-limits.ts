/**
 * Byte and count limits for employee attachment uploads.
 */
export const attachmentFileBytes = 10 * 1024 * 1024;
/**
 * Limit the submitted filename independently of the binary payload size. The display name travels as
 * JSON metadata even when the bytes are staged separately.
 */
export const attachmentNameCharacters = 255;
/**
 * Bound the number of originals allowed in one batch before allocating storage or encoding their
 * contents.
 */
export const attachmentBatchCount = 10;

/**
 * Allow standard Base64 expansion and the ordinary fields in the JSON request.
 */
export function attachmentBodyBytes(count: number) {
    // Base64 padding applies independently to each original. Round each file up to a complete group of
    // three bytes before multiplying, then add the shared envelope allowance once.
    return count * (4 * Math.ceil(attachmentFileBytes / 3)) + 256 * 1024;
}
