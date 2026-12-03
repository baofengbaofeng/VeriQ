/**
 * Node version output allows only the canonical stable three-part number of major version twenty-four, with bounded
 * digits preventing inflated uncontrolled manifest input and rejecting leading zeros, pre-release, and build suffixes;
 * this is only a compatibility condition, and the release identity is still jointly constrained by the specific
 * version, role path, and file digests in the complete inventory.
 */
export function isNode24Version(value: unknown): value is string {
    return typeof value === "string" && /^24\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})(?![\s\S])/.test(value);
}

/**
 * Besides satisfying the stable Node24 compatibility range, the standalone execution process must also not carry
 * Electron's process identity; a desktop embedded engine of the same major version cannot become background execution
 * capability; the caller must pass actual process facts and cannot treat this compatibility judgment as inventory or
 * signature authentication of an installed release.
 */
export function isIndependentNode24(versions: { node: string; electron?: string }): boolean {
    return !versions.electron && isNode24Version(versions.node);
}
