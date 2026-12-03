import { tx, useAppLocale } from "../../i18n/locale";
import { useTranslation } from "react-i18next";
import { type Draft, type Receipt, type Job } from "./adapters";
import { useEditorTranslationOptions } from "./i18n";
import { diagnosticRows } from "./editor-support";

export type ValidationCandidate = Pick<
    Receipt,
    "workspaceId" | "resourceId" | "jobId" | "revision" | "sourceHash" | "engineVersion"
> & { documentHash: string; generation: number };

/**
 * * Auto-publish accepts only receipts from the current compilation generation; if the draft snapshot or
 * permissions change while waiting, reject the current request and stop publishing.
 */
export type PublicationWaiter = {
    generation: number;
    revision: Draft["revision"];
    documentHash: Draft["documentHash"];
    resolve: (receipt: Receipt) => void;
    reject: (reason: unknown) => void;
};

export const receiptMatchesCandidate = (receipt: Receipt, candidate: ValidationCandidate) =>
    receipt.workspaceId === candidate.workspaceId &&
    receipt.resourceId === candidate.resourceId &&
    receipt.jobId === candidate.jobId &&
    receipt.revision === candidate.revision &&
    receipt.sourceHash === candidate.sourceHash &&
    receipt.engineVersion === candidate.engineVersion;

export function ValidationState({
    job,
    receipt,
    awaitingReceipt = false,
    showReceiptDetails = true,
}: {
    job: Job;
    receipt: Receipt | null;
    awaitingReceipt?: boolean;
    showReceiptDetails?: boolean;
}) {
    useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    // Show the waiting reason only when the API actually provides one; while server compilation is queued, do not
    // treat Runtime online status as evidence of validation success or failure.
    const state = [
        t(`validationStates.${job.state}`),
        job.outcome && t(`validationOutcomes.${job.outcome}`),
        job.waitReason && t(`validationWaitReasons.${job.waitReason}`),
        job.errorCode,
    ].filter(Boolean);
    return (
        <section>
            <p role="status">{state.join(" · ")}</p>
            {job.diagnostics?.length ? (
                <ul aria-label={tx("Compiler diagnostics")}>
                    {diagnosticRows(job.diagnostics).map(({ issue, key }) => (
                        <li key={key}>
                            <code>{issue.code}</code>{" "}
                            {issue.pathStatus === "EXACT" ? (
                                <code>{issue.path || "/"}</code>
                            ) : (
                                tx("Source path withheld")
                            )}
                            : {issue.message}
                        </li>
                    ))}
                </ul>
            ) : null}
            {job.state === "FINISHED" && !receipt && (
                <p>
                    {awaitingReceipt
                        ? t("checkingValidationReceipt")
                        : tx("尚无成功校验回执 / No successful validation receipt.")}
                </p>
            )}
            {receipt && showReceiptDetails && (
                <p>
                    {receipt.id} · {receipt.engineVersion} · {receipt.sourceHash}
                </p>
            )}
        </section>
    );
}
