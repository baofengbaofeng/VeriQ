import { requirePresent } from "@veriq/contracts/required";
import {
    installHostTransport,
    ApiError,
    CloudResourceAdapter,
    CloudReportAdapter,
    CloudAiAdapter,
    CloudAgentAdapter,
    type ReportAdapter,
} from "@veriq/web/adapters";
import type { PlatformComponents } from "@veriq/contracts";
import { readLocal } from "./local-query";
export { localResources } from "./local-query";
import { openDesktopStream } from "./stream";
import { nativeCloudReports } from "../features/reports/cloud-reports";
import { operation } from "./operation";

type S = PlatformComponents["schemas"];
const bridge = window.veriq;

function downloadCommand(path: string) {
    const command = operation(path, "GET", undefined, undefined, "download");
    if (
        ![
            "downloadRequirementOriginal",
            "downloadDefectAttachment",
            "downloadLibraryFile",
            "downloadAgentAttachment",
        ].includes(command.operation)
    )
        throw new Error("IPC_OPERATION_DENIED");
    return command;
}
/**
 * Resolve a supported attachment URL to a named save action. The host owns the destination and confirmation.
 */
export async function saveOriginal(path: string) {
    await bridge.saveDownload(downloadCommand(path));
}

/**
 * The desktop installs the transport once before mounting shared pages, report streams are pulled chunk by chunk at the
 * renderer's consumption pace and closed when the component cancels; generated source can be read, while raw evidence
 * and package downloads use separate native methods to keep the host boundary.
 */
export function installDesktopTransport(): void {
    installHostTransport({
        json: async (path, method, data, signal, headers) => {
            signal?.throwIfAborted();
            const command = operation(path, method, data, headers);
            const value = await bridge.cloud(command).catch((error: unknown) => {
                signal?.throwIfAborted();
                const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
                const failure = /\bHOST_HTTP_([45]\d\d) ([A-Z_]{1,80})$/.exec(message);
                if (failure)
                    throw new ApiError(requirePresent(failure[2]), requirePresent(failure[2]), Number(failure[1]), "");
                throw error;
            });
            // A newly allocated query must reach its owner even after cancellation so the
            // view can release the handle. Existing sample pages allocate no new reader.
            if (
                command.operation !== "createTableQuery" &&
                !(
                    command.operation === "previewHttpDataset" &&
                    command.data.samplePage &&
                    !("id" in command.data.samplePage)
                )
            )
                signal?.throwIfAborted();
            return value;
        },
        binary: async (path, signal) => {
            signal?.throwIfAborted();
            const attachment =
                /^\/workspaces\/[^/]+\/(?:attachment-library|agent\/sessions|test-defects|requirement-documents)\//;
            const value = attachment.test(path)
                ? await bridge.previewDownload(downloadCommand(path))
                : await bridge.cloud(operation(path, "GET"));
            signal?.throwIfAborted();
            if (!(value instanceof Uint8Array)) throw new Error("INVALID_SOURCE_BYTES");
            return new Response(new Uint8Array(value));
        },
        stream: (path, data, signal) =>
            openDesktopStream(bridge, operation(path, "POST", data, undefined, "stream"), signal),
    });
}

/**
 * Cloud pages reuse the existing business adapter, evidence buttons become native actions after host confirmation, and
 * the signed-package button downloads directly and verifies the signature; editing business resources and AI calls
 * still go through the current member's ordinary session authorization.
 */
export function cloudAdapters(workspaceId: string) {
    const resources = new CloudResourceAdapter(workspaceId);
    const reports = new CloudReportAdapter(workspaceId);
    const reportAdapter = nativeCloudReports(workspaceId, reports, (input) => bridge.artifact(input));
    return {
        resources,
        reports: reportAdapter,
        ai: new CloudAiAdapter(workspaceId),
        conversation: new CloudAgentAdapter(workspaceId, (sessionId, turnId, attachmentId) =>
            bridge.saveDownload({
                operation: "downloadAgentAttachment",
                params: { workspaceId, sessionId, turnId, attachmentId },
            }),
        ),
    };
}

/**
 * Local reports read a real SQLite snapshot and map it into the shared report component, and polling only reads
 * persisted progress without generating events; raw evidence is handled by the native authorization path, and an
 * offline report does not pretend an online formal gate passed.
 */
export class DesktopLocalReports implements ReportAdapter {
    readonly readOnly = true;
    /**
     * The local report adapter is fixed to an already selected workspace, and every subsequent read still compares the
     * actual workspace in the Agent snapshot. The read-only flag controls presentation.
     * The native host authorizes every evidence action independently.
     */
    constructor(readonly workspaceId: string) {}
    list: ReportAdapter["list"] = (query, signal) =>
        readLocal({ operation: "runPage", workspaceId: this.workspaceId, query }, signal);
    cases: ReportAdapter["cases"] = async (runId, query, signal) => {
        const page = await readLocal<S["ReportCasePageEnvelope"]["data"]>(
            { operation: "casesPage", workspaceId: this.workspaceId, runId, query },
            signal,
        );
        return page;
    };
    header: ReportAdapter["header"] = (runId, signal) =>
        readLocal({ operation: "reportHeader", workspaceId: this.workspaceId, runId }, signal);
    // The shared report shape expects a cases array. The header has only an aggregate
    // count, so callers must fetch the requested case page even when that count is known.
    report: ReportAdapter["report"] = async (runId, signal) => {
        const { finishedCaseCount: _, ...header } = await this.header(runId, signal);
        return { ...header, cases: [] };
    };
    display: ReportAdapter["display"] = (runId, attemptId, signal) =>
        readLocal({ operation: "reportDisplay", workspaceId: this.workspaceId, runId, attemptId }, signal);
    history: ReportAdapter["history"] = ({ runId, attemptId }, afterSequence, signal) =>
        readLocal(
            {
                operation: "reportEvents",
                workspaceId: this.workspaceId,
                runId,
                attemptId,
                afterSequence,
            },
            signal,
        );
    artifacts: ReportAdapter["artifacts"] = ({ runId, attemptId }, query, signal) =>
        readLocal({ operation: "artifactPage", workspaceId: this.workspaceId, runId, attemptId, query }, signal);
    /**
     * The shared Web Blob download interface is explicitly rejected in the local adapter, and raw evidence must go
     * through main's confirmation and native view/save flow; a caller cannot bypass host authorization to obtain file
     * contents merely because the report description is visible.
     */
    download = async (): Promise<Blob> => {
        throw new Error("NATIVE_ARTIFACT_REQUIRED");
    };
    /**
     * The audit page requests uniform pagination metadata through the current local scope. Legacy offline profiles only
     * have execution events and report history, and the host returns a real empty page for the audit collection.
     */
    audit: ReportAdapter["audit"] = (query, signal) =>
        readLocal({ operation: "auditPage", workspaceId: this.workspaceId, query }, signal);
    /**
     * Native evidence actions carry the fixed local flag and explicit Run association to the host, and save, Trace,
     * and screenshot form a limited action set; callers cannot add a path or custom program, nor change an existing
     * Attempt's ownership.
     */
    nativeArtifact: NonNullable<ReportAdapter["nativeArtifact"]> = async (
        { runId, attemptId, artifactId },
        action,
        signal,
        preferences,
    ) => {
        signal?.throwIfAborted();
        await bridge.artifact({
            local: true,
            runId,
            attemptId,
            artifactId,
            action,
            ...(preferences && { preferences }),
        });
    };
    /**
     * Offline subscription re-reads the real report at one-second intervals and stops on terminal state or
     * cancellation; the timer is only a read cadence, not a business completion signal. AbortSignal is checked both
     * during the wait and after the read, so switching views does not keep delivering the old report.
     */
    subscribe: ReportAdapter["subscribe"] = (id, receive, signal) =>
        this.subscribeHeader(id, ({ finishedCaseCount: _, ...header }) => receive({ ...header, cases: [] }), signal);
    subscribeHeader: ReportAdapter["subscribeHeader"] = async (runId, receive, signal) => {
        while (!signal.aborted) {
            const report = await this.header(runId, signal);
            signal.throwIfAborted();
            receive(report);
            if (report.run.state === "FINISHED") return;
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    signal.removeEventListener("abort", abort);
                    resolve();
                }, 1000);
                const abort = () => {
                    clearTimeout(timer);
                    resolve();
                };
                signal.addEventListener("abort", abort, { once: true });
            });
        }
    };
}
