import type { PlatformComponents } from "@veriq/contracts";
import { request } from "./api";
import { uploadAttachment } from "./attachment-upload";

export type StepFile = PlatformComponents["schemas"]["StepFile"];
export type StepManifest = Record<string, StepFile>;
export type StepFileReplacement =
    | File
    | Pick<PlatformComponents["schemas"]["LibraryVersion"], "id" | "name" | "version">;
export const stepFilePrefix = "step-files/";

export async function uploadStepFile(
    workspace: string,
    file: File,
    signal: AbortSignal,
    library?: { previous?: string },
) {
    const staged = await uploadAttachment(workspace, "STEP_FILE", file, signal);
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
