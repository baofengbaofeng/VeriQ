import type { PlatformComponents } from "@veriq/contracts";
import { request } from "./api";
import { uploadAttachment } from "./attachment-upload";

/**
 * The immutable step-file record returned after the service binds staged bytes to a version.
 */
export type StepFile = PlatformComponents["schemas"]["StepFile"];
/**
 * Resolve script-visible names to the precise file versions captured with this execution input.
 */
export type StepManifest = Record<string, StepFile>;
/**
 * A replacement can introduce local bytes or select a known library version. Keep these alternatives
 * distinct so reusing an existing version does not upload another copy.
 */
export type StepFileReplacement =
    | File
    | Pick<PlatformComponents["schemas"]["LibraryVersion"], "id" | "name" | "version">;
/**
 * Namespace step-file references separately from other logical paths in the same execution manifest.
 */
export const stepFilePrefix = "step-files/";

/**
 * Stage the original file before creating a version. Omit the library argument for a step-local file,
 * supply an empty object for a new library entry, or supply the prior identifier to append a version.
 */
export async function uploadStepFile(
    workspace: string,
    file: File,
    signal: AbortSignal,
    library?: { previous?: string },
) {
    const staged = await uploadAttachment(workspace, "STEP_FILE", file, signal);
    // An empty library object still selects the shared library route. Only a previous identifier
    // changes creation into a version append.
    const suffix = library?.previous ? `/${library.previous}/versions` : "";
    const version = await request<StepFile>(
        library ? `/workspaces/${workspace}/attachment-library${suffix}` : `/workspaces/${workspace}/step-files`,
        "POST",
        {
            ...staged,
            mediaType: file.type || "application/octet-stream",
        },
        signal,
    );
    // Staging acknowledges bytes only. Bind the returned version to those
    // bytes before a case or plan can reference it as an execution input.
    if (!version?.versionId || version.sha256 !== staged.sha256 || version.sizeBytes !== file.size)
        throw new Error("INVALID_STEP_FILE_RECEIPT");
    return version;
}
