/**
 * A verified legacy dataset offline bundle carries both the signed original and the compiler projection, and the worker
 * may read the data body of the same version locally in segments.
 */
import { randomUUID } from "node:crypto";
import { canonicalBytes, validateSchema, type AssetSnapshotV1, type ConnectedSourceSnapshotV2 } from "@veriq/contracts";
import { sha256 } from "../execution/release.ts";

/**
 * Each attempt accepts only one complete data read for the compiler and one for the execution case. The first frame is
 * returned to the private channel only after the signature snapshot and per-version digests are verified.
 */
export function signedLegacyDatasetReader(original: AssetSnapshotV1, projected: ConnectedSourceSnapshotV2) {
    // Compiler output containing an executable entry omits the verification target used only for the release receipt
    // check, and other fields in the signed original must still match byte for byte.
    const retained = { ...original };
    if (retained.entryCaseVersionIds.length) delete retained.validationTarget;
    if (sha256(canonicalBytes(retained)) !== projected.originalSha256) throw new Error("DATASET_HASH_MISMATCH");
    if (original.assets.some((asset) => asset.kind === "DATASET" && asset.document.schemaVersion !== "1.0"))
        throw new Error("OFFLINE_DATASET_VERSION_UNSUPPORTED");
    const reads = new Map<string, number>();
    let remaining = 2 * 16 * 1024 * 1024;
    let transfer: { bytes: Buffer; id: string; offset: number } | undefined;
    return (message: Record<string, unknown>) => {
        if (message.type !== "dataset") throw new Error("INVALID_DATASET_TRANSFER");
        if (message.selection !== undefined) {
            if (transfer || message.offset !== undefined || message.id !== undefined)
                throw new Error("INVALID_DATASET_TRANSFER");
            const selection = message.selection as { selection?: unknown; versionId?: unknown } | null;
            if (
                validateSchema("StaticDatasetSelection", selection).length ||
                selection?.selection !== "DATASET" ||
                typeof selection.versionId !== "string"
            )
                throw new Error("INVALID_DATASET_TRANSFER");
            const { versionId } = selection;
            const asset = original.assets.find((item) => item.versionId === versionId);
            const descriptor = projected.assets.find((item) => item.versionId === versionId);
            if (asset?.kind !== "DATASET" || descriptor?.kind !== "DATASET") throw new Error("BUNDLE_DATASET_MISSING");
            const count = reads.get(versionId) ?? 0;
            if (count >= 2) throw new Error("DATASET_TRANSFER_LIMIT");
            const bytes = Buffer.from(canonicalBytes(asset.document));
            if (bytes.length > 16 * 1024 * 1024 || bytes.length > remaining) throw new Error("DATASET_TRANSFER_LIMIT");
            if (sha256(bytes) !== descriptor.contentSha256) throw new Error("DATASET_HASH_MISMATCH");
            reads.set(versionId, count + 1);
            remaining -= bytes.length;
            transfer = { bytes, id: randomUUID(), offset: 0 };
        } else if (!transfer || message.id !== transfer.id || message.offset !== transfer.offset)
            throw new Error("INVALID_DATASET_TRANSFER");
        const { bytes, id, offset } = transfer;
        const end = Math.min(offset + 32768, bytes.length);
        const part = bytes.subarray(offset, end).toString("base64");
        transfer.offset = end;
        if (end === bytes.length) transfer = undefined;
        return { id, size: bytes.length, offset, part };
    };
}
