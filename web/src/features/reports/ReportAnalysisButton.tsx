import { useState } from "react";
import { useTranslation } from "react-i18next";
import { attachmentFileBytes } from "@veriq/contracts";
import { Button } from "../../components/Button";
import { tx } from "../../i18n/locale";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { useAgentWindow } from "../agent/agent-window";
import type { AgentDraftAttachment } from "../agent/draft-attachment";
import type { ReportAdapter, ReportHeader } from "./adapters";
import { reportI18n } from "./i18n";

const caseSampleSize = 3;
const attachmentSampleSize = 3;
const evidenceExtensions: Readonly<Record<string, string>> = { LOG: "txt", SCREENSHOT: "png" };

export function ReportAnalysisButton({
    adapter,
    report,
    workspaceId,
    rawEvidenceAllowed,
    signal,
}: {
    adapter: ReportAdapter;
    report: ReportHeader;
    workspaceId: string;
    rawEvidenceAllowed: boolean;
    signal?: AbortSignal;
}) {
    const agent = useAgentWindow();
    const active = useRequestLifetime(signal)?.signal;
    const { t } = useTranslation("reports", { i18n: reportI18n });
    const [preparing, setPreparing] = useState(false);
    const { run, statistics, gateAtExecution, gateNow } = report;

    async function openDraft() {
        if (!agent || !active || active.aborted || preparing) return;
        setPreparing(true);
        try {
            const readSignal = AbortSignal.any([active, AbortSignal.timeout(5000)]);
            const sample = await adapter
                .cases(
                    run.id,
                    {
                        size: caseSampleSize,
                        includeCaseTitles: true,
                        includeDiagnostics: true,
                        diagnosticKinds: "FAILURE",
                    },
                    readSignal,
                )
                .catch(() => undefined);
            active.throwIfAborted();

            const attachments: AgentDraftAttachment[] = [];
            const seen = new Set<string>();
            // Native evidence is saved by the host and never sampled into the renderer.
            const readFiles = rawEvidenceAllowed && !adapter.nativeArtifact ? adapter.runArtifacts : undefined;
            if (readFiles && sample?.items.length) {
                const evidence = await Promise.allSettled(
                    sample.items.map((row) =>
                        readFiles(
                            run.id,
                            { size: 25, caseExecutionId: row.id, states: "AVAILABLE", kinds: "LOG,SCREENSHOT" },
                            readSignal,
                        ),
                    ),
                );
                active.throwIfAborted();
                for (const [index, result] of evidence.entries()) {
                    if (result.status !== "fulfilled") continue;
                    const row = sample.items[index];
                    const failed = new Set(
                        row.attempts
                            .filter((attempt) => attempt.outcome === "FAILED" || attempt.outcome === "ERROR")
                            .map((attempt) => attempt.id),
                    );
                    for (const file of result.value.items) {
                        const extension = evidenceExtensions[file.kind];
                        if (
                            attachments.length >= attachmentSampleSize ||
                            !extension ||
                            file.caseExecutionId !== row.id ||
                            !failed.has(file.attemptId) ||
                            file.state !== "AVAILABLE" ||
                            file.sizeBytes <= 0 ||
                            file.sizeBytes > attachmentFileBytes ||
                            seen.has(file.sha256)
                        ) {
                            continue;
                        }
                        seen.add(file.sha256);
                        const name = `${file.kind.toLowerCase()}-${file.id}.${extension}`;
                        attachments.push({
                            id: file.id,
                            name,
                            sizeBytes: file.sizeBytes,
                            download: async (sendSignal) => {
                                const blob = await adapter.download(file.attemptId, file.id, sendSignal);
                                sendSignal.throwIfAborted();
                                if (blob.size !== file.sizeBytes) throw new Error(t("analysisAttachmentError"));
                                return new File([blob], name);
                            },
                        });
                    }
                }
            }

            function gateText(gate: ReportHeader["gateNow"]) {
                const status = t(gate.passed ? "gatePass" : "gateBlocked");
                const reasons = (gate.reasons ?? []).map((reason) =>
                    t(`gateReasons.${reason}`, { defaultValue: t("gateReasonUnknown") }),
                );
                return [status, ...new Set(reasons)].join(" · ");
            }
            const caseDetails = sample?.items.map((row) => {
                const title = row.title?.replace(/\s+/gu, " ").slice(0, 200);
                const codes = row.diagnostics?.failureCodes.slice(0, 5).join(", ");
                const recovery = row.diagnostics?.retryRecovered ? t("diagnostics.recovery") : "";
                return `- ${[title, row.id, codes, recovery].filter(Boolean).join(" · ")}`;
            });
            const sections = [
                t("analysisPrompt"),
                [
                    `${t("runId")}: ${run.id}`,
                    `${t("runSource")}: ${tx(`Run source: ${run.source}`)}`,
                    `${tx("Status")}: ${tx(`Run state: ${run.state}`)}`,
                    ...(run.outcome ? [`${t("runOutcome")}: ${tx(`Run outcome: ${run.outcome}`)}`] : []),
                    `${t("gateAt")}: ${gateText(gateAtExecution)}`,
                    `${t("gateNow")}: ${gateText(gateNow)}`,
                    [
                        `${t("cases")}: ${statistics.caseCount}`,
                        `${t("firstPass")}: ${statistics.firstPassCount}`,
                        `${t("retryPass")}: ${statistics.retryPassCount}`,
                        `${t("infra")}: ${statistics.infrastructureErrorCount}`,
                    ].join(" · "),
                ].join("\n"),
                caseDetails?.length ? [t("analysisFailedCases"), ...caseDetails].join("\n") : "",
            ];
            agent.open({
                kind: "draft",
                workspaceId,
                title: `${t("analysisContextTitle")} · ${run.id.split("-").at(-1)}`,
                context: { domain: "EXECUTION_REPORT", runId: run.id },
                summary: {
                    title: t("analysisContextTitle"),
                    subtitle: `${t("cases")}: ${statistics.caseCount} · ${tx(`Run state: ${run.state}`)}`,
                    details: [
                        [t("runId"), run.id],
                        [t("gateAt"), gateText(gateAtExecution)],
                        [t("gateNow"), gateText(gateNow)],
                        ...(caseDetails?.length ? [[t("analysisFailedCases"), caseDetails.join("\n")] as const] : []),
                    ],
                },
                prompt: sections.filter(Boolean).join("\n\n"),
                attachments,
            });
        } catch (failure) {
            if (!active.aborted) throw failure;
        } finally {
            if (!active.aborted) setPreparing(false);
        }
    }

    return (
        agent && (
            <Button
                tone="secondary"
                disabled={preparing || !active}
                aria-busy={preparing}
                onClick={() => void openDraft()}
            >
                {tx("Analyze report with Agent")}
            </Button>
        )
    );
}
