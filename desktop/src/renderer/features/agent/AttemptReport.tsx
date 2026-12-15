import { useState } from "react";
import { Button, FormDialog, useAppLocale } from "@veriq/web/desktop";
import type { AttemptReport, Scope } from "../../../shared/concurrency";

export function OriginalReport({ scope, attempt, generation }: { scope: Scope; attempt: string; generation: number }) {
    const { language } = useAppLocale();
    const label = (zh: string, en: string) => (language === "zh" ? zh : en);
    const [open, show] = useState(false);
    const [error, failed] = useState(false);
    const [result, setResult] = useState<AttemptReport>();
    const title = label("原报告", "Original report");
    const load = window.veriq.attemptReport;
    if (!load) return null;
    return (
        <>
            <Button
                tone="secondary"
                onClick={async () => {
                    show(true);
                    failed(false);
                    setResult(undefined);
                    try {
                        const response = await load(scope, attempt, generation);
                        if (response.attemptId !== attempt) throw new Error("SCOPE_MISMATCH");
                        setResult(response);
                    } catch {
                        failed(true);
                    }
                }}
            >
                {title}
            </Button>
            <FormDialog open={open} onOpenChange={show} title={title} description={<code>{attempt}</code>}>
                {error ? (
                    <p role="alert">{label("报告暂不可用。", "Report unavailable.")}</p>
                ) : result ? (
                    <dl className="agent-metrics">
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
                    <p role="status">{label("正在读取…", "Loading…")}</p>
                )}
            </FormDialog>
        </>
    );
}
