/**
 * A cross-process request may only use a plain key-value object. When the caller supplies a key set, extra fields are
 * also rejected, ensuring the envelope carries only the information the protocol has agreed on.
 */
export function commandObject(value: unknown, keys?: readonly string[]): Record<string, unknown> {
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        (keys && Object.keys(value).some((key) => !keys.includes(key)))
    )
        throw new Error("IPC_PAYLOAD_INVALID");
    return value as Record<string, unknown>;
}
