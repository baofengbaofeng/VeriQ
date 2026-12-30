import { getDomain } from "tldts";

/**
 * Only a complete leftmost wildcard is allowed. Never expand a public suffix.
 */
function parseRule(rule: string) {
    try {
        const url = new URL(rule);
        // Require a canonical origin with no pathname, credentials, query or fragment. Comparing only
        // parsed hostnames would silently discard extra restrictions an operator may have intended.
        if (rule !== url.origin || !["http:", "https:"].includes(url.protocol)) return;
        if (!rule.includes("*")) return url;
        // Include private suffixes when deciding whether a wildcard has a registrable root. Hosting
        // providers can delegate sibling subdomains to unrelated customers.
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

/**
 * Check one environment rule using the same parser that enforces it at request time. Supply a
 * serialized origin, with an optional wildcard occupying the complete leftmost host label.
 */
export const validOriginRule = (rule: string) => !!parseRule(rule);

/**
 * Require a concrete canonical target and a rule matching its scheme and port. A wildcard covers
 * descendants at any depth while leaving the bare parent outside the grant.
 */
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
        // Exact matches take precedence for this rule. Wildcard suffix matching keeps the leading dot
        // as a label boundary so an unrelated hostname sharing a text suffix cannot qualify.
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
