import type { PlatformComponents } from "@veriq/contracts";
import type { ReportAdapter } from "@veriq/web/desktop";
import type { DesktopBridge } from "../../../shared/bridge";

type Report = PlatformComponents["schemas"]["RunReportDTO"];

/**
 * The raw evidence button for cloud reports uses the Attempt-to-Run ownership established by the displayed report, and
 * the decorator keeps the shared report read and subscription interfaces; this mapping only provides request context,
 * and main and the server still re-check the workspace, artifact scope, and current permission.
 */
export function nativeCloudReports(
    workspaceId: string,
    reports: ReportAdapter,
    artifact: DesktopBridge["artifact"],
): ReportAdapter {
    const runs = new Map<string, string>();
    const remember = (report: Report, runId: string) => {
        if (report.run.workspaceId !== workspaceId || report.run.id !== runId)
            throw new Error("REPORT_CONTEXT_MISMATCH");
        for (const item of report.cases)
            for (const attempt of item.attempts) {
                const previous = runs.get(attempt.id);
                if (previous && previous !== runId) throw new Error("REPORT_CONTEXT_MISMATCH");
                runs.set(attempt.id, runId);
            }
        return report;
    };
    const cases = reports.cases.bind(reports);
    reports.cases = async (runId, query, signal) => {
        const page = await cases(runId, query, signal);
        for (const row of page.items)
            for (const attempt of row.attempts) {
                const previous = runs.get(attempt.id);
                if (previous && previous !== runId) throw new Error("REPORT_CONTEXT_MISMATCH");
                runs.set(attempt.id, runId);
            }
        return page;
    };
    const original = reports.report.bind(reports);
    reports.report = async (...args) => remember(await original(...args), args[0]);
    const subscribe = reports.subscribe.bind(reports);
    reports.subscribe = (runId, receive, signal) =>
        subscribe(runId, (report) => receive(remember(report, runId)), signal);
    const nativeArtifact: NonNullable<ReportAdapter["nativeArtifact"]> = async (
        attemptId,
        artifactId,
        action,
        signal,
        preferences,
    ) => {
        signal?.throwIfAborted();
        const runId = runs.get(attemptId);
        if (!runId) throw new Error("REPORT_CONTEXT_MISSING");
        await artifact({ local: false, runId, attemptId, artifactId, action, ...(preferences && { preferences }) });
    };
    return Object.assign(reports, { nativeArtifact });
}
