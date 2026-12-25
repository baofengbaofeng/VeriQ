import { PreviewButton } from "../../components/attachments/PreviewButton";
import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { traceViewerPreferences } from "@veriq/ui/trace-viewer";
import { useTranslation } from "react-i18next";
import { IconButton } from "../../components/Button";
import { RowActions, RowActionSlot } from "../../components/TableActions";
import { Tooltip } from "../../components/Tooltip";
import { useOperationFeedback } from "../../components/operation-feedback";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import type { ReportAdapter, ReportArtifact } from "./adapters";
import { reportI18n } from "./i18n";
import { canPreviewReportEvidence, ReportEvidencePreview } from "./ReportEvidencePreview";

export function EvidenceNumber({ id, number }: { id: string; number: number }) {
    return (
        <td className="vq-table-sequence">
            <Tooltip content={id} disableHoverableContent>
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard access to the evidence identifier. */}
                <span tabIndex={0}>{number}</span>
            </Tooltip>
        </td>
    );
}

type Preview = {
    attemptId: string;
    artifact: ReportArtifact;
    kindLabel: string;
    trigger: HTMLButtonElement;
    signal: AbortSignal;
};

export function useReportEvidenceActions(
    adapter: ReportAdapter,
    runId: string,
    allowed: boolean,
    signal?: AbortSignal,
) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
    const { language } = useAppLocale();
    const feedback = useOperationFeedback();
    const [preview, setPreview] = useState<Preview>();
    const scope = useRef<AbortSignal>();
    // biome-ignore lint/correctness/useExhaustiveDependencies: Adapter and permission changes revoke pending reads.
    useEffect(() => {
        const controller = new AbortController();
        const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        scope.current = active;
        const close = () => setPreview(undefined);
        active.addEventListener("abort", close, { once: true });
        return () => {
            active.removeEventListener("abort", close);
            controller.abort();
        };
    }, [adapter, runId, allowed, signal]);

    const activePreview =
        allowed && preview?.signal === scope.current && !preview?.signal.aborted ? preview : undefined;

    function openPreview(artifact: ReportArtifact, attemptId: string, kindLabel: string, trigger: HTMLButtonElement) {
        const active = scope.current;
        if (!active || active.aborted) return;
        if (adapter.nativeArtifact) {
            void adapter
                .nativeArtifact(
                    { runId, attemptId, artifactId: artifact.id },
                    artifact.kind === "TRACE" ? "trace" : "preview",
                    active,
                    artifact.kind === "TRACE" ? traceViewerPreferences(language) : undefined,
                )
                .catch((error: unknown) => {
                    if (!active.aborted)
                        feedback.showFailure(error instanceof Error ? error.message : t("evidenceFailed"));
                });
        } else {
            setPreview({ artifact, attemptId, kindLabel, trigger, signal: active });
        }
    }

    function download(artifact: ReportArtifact, attemptId: string, trigger: HTMLButtonElement) {
        const active = scope.current;
        if (!active || active.aborted) return;
        if (adapter.nativeArtifact) {
            void adapter
                .nativeArtifact({ runId, attemptId, artifactId: artifact.id }, "save", active)
                .catch((error: unknown) => {
                    if (!active.aborted)
                        feedback.showFailure(error instanceof Error ? error.message : t("evidenceFailed"));
                });
            return;
        }
        const task = feedback.showPending(tx("Working…"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => task.dismiss();
        active.addEventListener("abort", dismiss, { once: true });
        void adapter
            .download(attemptId, artifact.id, active)
            .then((blob) => {
                if (active.aborted) return;
                const url = URL.createObjectURL(blob);
                const link = document.createElement("a");
                const name = `evidence-${artifact.id}`;
                const names = {
                    TRACE: "trace.zip",
                    HTML: "report.html",
                    JUNIT: "junit.xml",
                    SCREENSHOT: `${name}.png`,
                    LOG: `${name}.log`,
                };
                link.href = url;
                link.download = Object.hasOwn(names, artifact.kind)
                    ? names[artifact.kind as keyof typeof names]
                    : `${name}.bin`;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                task.complete("success", t("downloadStarted"));
            })
            .catch((error: unknown) => {
                if (!active.aborted)
                    task.complete("failure", error instanceof Error ? error.message : t("evidenceFailed"));
            })
            .finally(() => active.removeEventListener("abort", dismiss));
    }

    return {
        actions(artifact: ReportArtifact, attemptId: string, kindLabel: string) {
            if (!allowed || artifact.state !== "AVAILABLE") return null;
            const canPreview = canPreviewReportEvidence(artifact.kind, !!adapter.nativeArtifact);
            const previewLabel = t("previewEvidence", { kind: kindLabel });
            const downloadLabel = t("downloadEvidence", { kind: kindLabel });
            return (
                <RowActions>
                    <RowActionSlot>
                        {artifact.kind === "DOWNLOAD" && artifact.filename?.trim() && !adapter.nativeArtifact ? (
                            <PreviewButton
                                label={previewLabel}
                                name={artifact.filename.trim()}
                                signal={signal}
                                load={(active) => adapter.download(attemptId, artifact.id, active)}
                                save={(trigger) => download(artifact, attemptId, trigger)}
                            />
                        ) : (
                            canPreview && (
                                <Tooltip
                                    content={<span className="report-evidence-action-tooltip">{previewLabel}</span>}
                                    disableHoverableContent
                                >
                                    <IconButton
                                        aria-label={previewLabel}
                                        onClick={(event) =>
                                            openPreview(artifact, attemptId, kindLabel, event.currentTarget)
                                        }
                                    >
                                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                                            <use href={`${icons}#view`} />
                                        </svg>
                                    </IconButton>
                                </Tooltip>
                            )
                        )}
                    </RowActionSlot>
                    <Tooltip
                        content={<span className="report-evidence-action-tooltip">{downloadLabel}</span>}
                        disableHoverableContent
                    >
                        <IconButton
                            aria-label={downloadLabel}
                            onClick={(event) => download(artifact, attemptId, event.currentTarget)}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M8 2v8m-3-3 3 3 3-3M3 10v3h10v-3"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                />
                            </svg>
                        </IconButton>
                    </Tooltip>
                </RowActions>
            );
        },
        dialog: (
            <Dialog.Root open={!!activePreview} onOpenChange={(open) => !open && setPreview(undefined)}>
                {activePreview && (
                    <ReportEvidencePreview
                        key={`${activePreview.attemptId}/${activePreview.artifact.id}`}
                        adapter={adapter}
                        {...activePreview}
                    />
                )}
            </Dialog.Root>
        ),
    };
}
