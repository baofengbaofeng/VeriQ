import { isAllowedOrigin } from "@veriq/contracts";
/**
 * Resolve a business path relative to the configured base, requiring both a matching origin and an
 * explicit environment grant. Reject malformed or ambiguous path forms before handing the result to a
 * browser or request client.
 */
export function authorizedURL(path: string, base: string, origins: string[]): URL {
    // Validate each decoding layer. A path can satisfy the initial root-relative check yet acquire a
    // second leading slash, a backslash or control characters after decoding.
    let decoded = path;
    while (true) {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters and DEL in paths
        if (!/^\/(?!\/)/u.test(decoded) || /[\\\u0000-\u001f\u007f]/u.test(decoded)) throw new Error("INVALID_PATH");
        let next: string;
        try {
            next = decodeURIComponent(decoded);
        } catch {
            throw new Error("INVALID_PATH");
        }
        if (next === decoded) break;
        decoded = next;
    }
    // Use the original encoding for the actual request. The decoded forms above are validation inputs
    // only, since decoding reserved characters can change how the server interprets the resource name.
    const url = new URL(path, base);
    if (url.origin !== new URL(base).origin || !isAllowedOrigin(origins, url.origin))
        throw new Error("ORIGIN_NOT_ALLOWED");
    return url;
}
