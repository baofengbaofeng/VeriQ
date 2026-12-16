import { isAllowedOrigin } from "@veriq/contracts";
/**
 * Public function authorizedURL resolves a relative path on the business base URL: rejects addresses outside the
 * authorized Origin (authorizedURL/INVALID_PATH).
 */
export function authorizedURL(path: string, base: string, origins: string[]): URL {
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
    const url = new URL(path, base);
    if (url.origin !== new URL(base).origin || !isAllowedOrigin(origins, url.origin))
        throw new Error("ORIGIN_NOT_ALLOWED");
    return url;
}
