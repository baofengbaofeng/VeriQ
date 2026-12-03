/**
 * The GUI inventory type expresses only exact byte facts for regular files and the digest of the entire canonical
 * serialization; it contains no approval state or arbitrary read interface. The runtime version is produced by an
 * actual scan in the same-named MJS, and TypeScript consumers cannot promote a self-reported object into trusted
 * input via this declaration.
 */
export interface DesktopGuiInventory {
    bytes: Buffer;
    sha256: string;
    files: { path: string; sizeBytes: number; sha256: string }[];
}
/**
 * The scan scope is fixed to the real GUI output root chosen by the caller; entry existence, full resource coverage,
 * and link rejection are all enforced by the runtime implementation. The returned digest is only for independent
 * expected-value comparison, and signing and provenance approval must be explicitly completed by the outer layer;
 * verification cannot be inferred from the type.
 */
export function desktopInventory(directory: string): Promise<DesktopGuiInventory>;
