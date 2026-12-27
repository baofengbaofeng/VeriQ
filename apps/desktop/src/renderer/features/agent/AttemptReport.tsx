import { useRef, useState } from "react";
import { Button, FormDialog, Spinner, useAppLocale } from "@veriq/web/desktop";
import type { AttemptReport, Scope } from "../../../shared/concurrency";

export function OriginalReport({ scope, attempt, generation }: { scope: Scope; attempt: string; generation: number }) {
    const { language } = useAppLocale();
    const label = (zh: string, en: string) => (language === "zh" ? zh : en);
    const [open, show] = useState(false);
    const [error, failed] = useState(false);
    const [result, setResult] = useState<AttemptReport>();
    const title = label("原报告", "Original report");
    const request = useRef(0);
    const load = window.veriq.attemptReport;
    if (!load) return null;
    const read = async () => {
        const current = ++request.current;
        failed(false);
        setResult(undefined);
        try {
            const response = await load(scope, attempt, generation);
            if (response.attemptId !== attempt) throw new Error("SCOPE_MISMATCH");
            if (current === request.current) setResult(response);
        } catch {
            if (current === request.current) failed(true);
        }
    };
    return (
        <>
            <Button
                tone="secondary"
                onClick={() => {
                    show(true);
                    void read();
                }}
            >
                {title}
            </Button>
            <FormDialog
                open={open}
                size="large"
                onOpenChange={(next) => {
                    // Closing a report retires its read even if the same attempt is immediately reopened.
                    if (!next) request.current++;
                    show(next);
                }}
                title={title}
                description={<code>{attempt}</code>}
            >
                {error ? (
                    <div className="agent-actions">
                        <p role="alert">{label("暂时无法读取原报告", "Report unavailable")}</p>
                        <Button tone="secondary" onClick={read}>
                            {label("重试", "Retry")}
                        </Button>
                    </div>
                ) : result ? (
                    <dl className="agent-metrics agent-report-details">
                        {[
                            ["Run", result.runId],
                            ["Job", result.jobId],
                            [label("阶段", "Phase"), result.phase],
                            [label("结果", "Outcome"), result.outcome],
                            [label("证据", "Evidence"), result.evidence],
                            [label("容量", "Capacity"), result.capacity],
                            [label("事件数", "Events"), result.eventCount],
                            [label("回执", "Receipt"), result.receipt],
                        ].map(([name, value]) => (
                            <div key={name}>
                                <dt>{name}</dt>
                                <dd>
                                    <code>{value ?? "—"}</code>
                                </dd>
                            </div>
                        ))}
                    </dl>
                ) : (
                    <Spinner label={label("正在读取…", "Loading…")} />
                )}
            </FormDialog>
        </>
    );
}
