// Both editors compare immutable server identities. The digest on a
// published version describes the document, not its compilation closure.
import { ApiError } from "../../transport/api";
import type { Draft, ResourceAdapter, Version } from "./adapters";

export type Preview = Awaited<ReturnType<ResourceAdapter["preview"]>>;

function stale(): never {
    throw new ApiError("STALE_REVISION", "STALE_REVISION", 409, "");
}

/**
 * Read the candidate before starting any job or receipt waiter.
 */
export async function publicationCandidate(
    adapter: Pick<ResourceAdapter, "preview" | "resource">,
    workspaceId: string,
    draft: Draft,
    signal: AbortSignal,
    check: () => void,
) {
    signal.throwIfAborted();
    check();
    const preview = await adapter.preview(draft.resourceId, signal);
    signal.throwIfAborted();
    check();
    if (
        !preview.candidateVersionId ||
        preview.resourceId !== draft.resourceId ||
        preview.revision !== draft.revision ||
        preview.documentHash !== draft.documentHash
    )
        stale();
    const resource = await adapter.resource(draft.resourceId, signal);
    signal.throwIfAborted();
    check();
    if (resource.workspaceId !== workspaceId || resource.id !== draft.resourceId || resource.status === "ARCHIVED")
        stale();
    return { preview, exists: resource.latestVersionId === preview.candidateVersionId };
}

/**
 * A candidate read can prove existence, never who committed the write.
 */
export function verifyCandidate(workspaceId: string, preview: Preview, version: Version) {
    if (
        version.workspaceId !== workspaceId ||
        version.resourceId !== preview.resourceId ||
        version.id !== preview.candidateVersionId ||
        version.sha256 !== preview.documentHash
    )
        stale();
    return version;
}

/**
 * Resolve an ambiguous write with one exact read, without a second POST.
 */
export async function publishCandidate(
    adapter: Pick<ResourceAdapter, "publish" | "version">,
    workspaceId: string,
    preview: Preview,
    proof: string,
    signal: AbortSignal,
    check: () => void,
) {
    signal.throwIfAborted();
    check();
    const { resourceId, revision, candidateVersionId } = preview;
    let version: Version;
    let existing = false;
    try {
        version = await adapter.publish(resourceId, { revision, validationReceiptId: proof }, signal);
    } catch (error) {
        signal.throwIfAborted();
        check();
        if (error instanceof ApiError && error.status < 500 && ![408, 409].includes(error.status)) throw error;
        const found = await adapter.version(resourceId, candidateVersionId, signal).catch(() => undefined);
        signal.throwIfAborted();
        if (!found) throw error;
        version = found;
        existing = true;
    }
    signal.throwIfAborted();
    check();
    return { version: verifyCandidate(workspaceId, preview, version), existing };
}
