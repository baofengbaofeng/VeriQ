/**
 * 跨进程请求只能使用普通键值对象。调用者提供键集合时，额外字段也会被拒绝，确保信封只携带协议约定的信息。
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
