/**
 * Format attachment sizes for display using 1,024 bytes per unit and at most three fractional digits.
 * Retain the original byte count for upload limits and receipt comparisons.
 */
export function fileSize(bytes: number) {
    return `${Number((bytes / 1024).toFixed(3))} KB`;
}
