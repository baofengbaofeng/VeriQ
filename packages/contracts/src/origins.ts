import { getDomain } from "tldts";

/**
 * Only a complete leftmost wildcard is allowed. Never expand a public suffix.
 */
function parseRule(rule: string) {
    try {
        const url = new URL(rule);
        if (rule !== url.origin || !["http:", "https:"].includes(url.protocol)) return;
        if (!rule.includes("*")) return url;
        const root = url.hostname.slice(2);
        if (
            url.hostname.startsWith("*.") &&
            !root.includes("*") &&
            !root.endsWith(".") &&
            getDomain(root, { allowPrivateDomains: true }) &&
            !/^[0-9.]+$/u.test(root)
        )
            return url;
    } catch {
        return;
    }
}

export const validOriginRule = (rule: string) => !!parseRule(rule);

export function isAllowedOrigin(rules: Iterable<string>, origin: string): boolean {
    let target: URL;
    try {
        target = new URL(origin);
    } catch {
        return false;
    }
    if (origin !== target.origin || target.hostname.includes("*")) return false;
    for (const rule of rules) {
        const allowed = parseRule(rule);
        if (!allowed || allowed.protocol !== target.protocol || allowed.port !== target.port) continue;
        if (rule === origin) return true;
        if (
            allowed.hostname.startsWith("*.") &&
            target.hostname.endsWith(allowed.hostname.slice(1)) &&
            !target.hostname.startsWith(".") &&
            !target.hostname.includes("..")
        )
            return true;
    }
    return false;
}
