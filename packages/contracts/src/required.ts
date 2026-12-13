/**
 * Check a required lookup where the surrounding protocol guarantees a result.
 *
 * Keep zero, false and empty strings intact. Never include the input in the thrown error because callers may
 * handle credentials, report fragments or other private values.
 */
export function requirePresent<T>(value: T): NonNullable<T> {
    if (value === undefined || value === null) throw new TypeError("Required value is missing");
    return value;
}

/**
 * Retain explicit JSON null values when the protocol distinguishes them from absent keys.
 */
export function requireDefined<T>(value: T | undefined): T {
    if (value === undefined) throw new TypeError("Required key is missing");
    return value;
}
