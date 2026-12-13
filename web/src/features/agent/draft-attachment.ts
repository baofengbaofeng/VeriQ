/**
 * A private source reference staged in the composer until the employee sends it.
 */
export type AgentDraftAttachment = { id: string; name: string } & (
    | { sizeBytes: number; download: (signal: AbortSignal) => Promise<File> }
    | { sizeBytes?: number; requirementDocumentId: string }
);
