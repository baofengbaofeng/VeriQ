import type { FormEvent } from "react";

type EvidenceType = "manual" | "automated";
export type SourceEvidenceDraft = { type: EvidenceType; executionId: string };

export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$(?![\s\S])/i;
export const evidenceLabels = {
    manual: "Test defect manual execution",
    automated: "Test defect automated execution",
} as const;

export function submitter(event: FormEvent<HTMLFormElement>) {
    const button = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
    return button instanceof HTMLElement ? button : event.currentTarget;
}
