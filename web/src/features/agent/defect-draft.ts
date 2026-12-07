/** A private source reference staged in the composer until the employee sends it. */
export type DefectDraftAttachment = {
    id: string;
    name: string;
    sizeBytes: number;
    download: (signal: AbortSignal) => Promise<File>;
};
