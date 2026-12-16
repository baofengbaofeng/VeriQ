import type { PlatformComponents } from "@veriq/contracts";
import type { ReportAdapter } from "@veriq/web/adapters";
import type { DesktopBridge } from "../../../shared/bridge";

type Report = PlatformComponents["schemas"]["RunReportDTO"];

// A run's artifacts and cases are independent pages. The host checks ownership and
// current grants for every action, regardless of the pages already loaded.
export function nativeCloudReports(
    workspaceId: string,
    reports: ReportAdapter,
    artifact: DesktopBridge["artifact"],
): ReportAdapter {
    const checked = <T extends Pick<Report, "run">>(report: T, runId: string) => {
        if (report.run.workspaceId !== workspaceId || report.run.id !== runId)
            throw new Error("REPORT_CONTEXT_MISMATCH");
        return report;
    };
    return {
        cloudWorkspaceId: workspaceId,
        readOnly: reports.readOnly,
        list: reports.list.bind(reports),
        cases: reports.cases.bind(reports),
        display: reports.display.bind(reports),
        history: reports.history.bind(reports),
        artifacts: reports.artifacts.bind(reports),
        ...(reports.runArtifacts && { runArtifacts: reports.runArtifacts.bind(reports) }),
        audit: reports.audit.bind(reports),
        report: async (id, signal) => checked(await reports.report(id, signal), id),
        header: async (id, signal) => checked(await reports.header(id, signal), id),
        subscribe: (id, receive, signal) => reports.subscribe(id, (report) => receive(checked(report, id)), signal),
        subscribeHeader: (id, receive, signal) =>
            reports.subscribeHeader(id, (header) => receive(checked(header, id)), signal),
        download: async () => {
            throw new Error("NATIVE_ARTIFACT_REQUIRED");
        },
        nativeArtifact: async ({ runId, attemptId, artifactId }, action, signal, preferences) => {
            signal?.throwIfAborted();
            await artifact({ local: false, runId, attemptId, artifactId, action, ...(preferences && { preferences }) });
        },
    };
}
