/**
 * JSON objects are unordered. Preserve ordering in steps, selections and rows.
 */
export function sameDocument(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
    if (Array.isArray(left) || Array.isArray(right)) {
        return (
            Array.isArray(left) &&
            Array.isArray(right) &&
            left.length === right.length &&
            left.every((value, index) => sameDocument(value, right[index]))
        );
    }
    const keys = Object.keys(left);
    return (
        keys.length === Object.keys(right).length &&
        keys.every(
            (key) =>
                Object.hasOwn(right, key) &&
                sameDocument((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
        )
    );
}
