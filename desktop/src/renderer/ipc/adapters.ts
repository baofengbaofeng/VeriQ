import { requirePresent } from "@veriq/contracts/required";
import {
    installHostTransport,
    ApiError,
    CloudResourceAdapter,
    CloudReportAdapter,
    CloudAiAdapter,
    CloudAgentAdapter,
    type ReportAdapter,
} from "@veriq/web/desktop";
import type { PlatformComponents } from "@veriq/contracts";
import type { CloudOperation } from "../../shared/operations.generated";
import { readLocal } from "./local-query";
export { localResources } from "./local-query";
import { openDesktopStream } from "./stream";
import { nativeCloudReports } from "../features/reports/cloud-reports";
import catalog from "../../shared/operations.generated.json";

type S = PlatformComponents["schemas"];
const bridge = window.veriq;

/**
 * Relative paths of the shared Cloud adapter are converted inside the renderer into established operation names and
 * structured parameters, and IPC messages carry no paths or headers; this matching only provides compatibility for old
 * views, and the host independently re-checks all authorization and input.
 */
function operation(path: string, method: string, data?: unknown, headers?: Record<string, string>): CloudOperation {
    const url = new URL("/api/v1" + path, "https://veriq.invalid");
    for (const [name, rule] of Object.entries(catalog)) {
        if (rule.method !== method) continue;
        const names: string[] = [];
        const pattern = rule.path.replace(/\{([^}]+)\}/g, (_all, name: string) => {
            names.push(name);
            return "([^/]+)";
        });
        const match = new RegExp("^" + pattern + "$").exec(url.pathname);
        if (!match) continue;
        const params = Object.fromEntries(
            names.map((name, index) => [name, decodeURIComponent(requirePresent(match[index + 1]))]),
        );
        const query = Object.fromEntries(
            [...url.searchParams].map(([key, value]) => {
                const schema = (rule.queries as Record<string, { type?: string }>)[key];
                return [
                    key,
                    schema?.type === "integer" ? Number(value) : schema?.type === "boolean" ? value === "true" : value,
                ];
            }),
        );
        const turn = headers?.["X-VeriQ-Agent-Form"];
        if (turn !== undefined && !("agentForm" in rule && rule.agentForm)) throw new Error("HOST_HEADER_DENIED");
        if (headers && Object.keys(headers).some((key) => key !== "Idempotency-Key" && key !== "X-VeriQ-Agent-Form"))
            throw new Error("HOST_HEADER_DENIED");
        return {
            operation: name,
            ...(names.length ? { params } : {}),
            ...(url.search ? { query } : {}),
            ...(data === undefined ? {} : { data }),
            ...(turn === undefined ? {} : { agentFormTurnId: turn }),
            ...(headers?.["Idempotency-Key"] ? { idempotencyKey: headers["Idempotency-Key"] } : {}),
        } as CloudOperation;
    }
    throw new Error("HOST_OPERATION_UNAVAILABLE");
}

export async function saveOriginal(path: string) {
    const command = operation(path, "GET");
    if (command.operation !== "downloadRequirementOriginal" && command.operation !== "downloadDefectAttachment")
        throw new Error("IPC_OPERATION_DENIED");
    await bridge.saveDownload(command);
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
                const failure = error instanceof Error && /\bHOST_HTTP_([45]\d\d) ([A-Z_]{1,80})$/.exec(error.message);
                if (failure)
                    throw new ApiError(requirePresent(failure[2]), requirePresent(failure[2]), Number(failure[1]), "");
                throw error;
            });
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
            const value = await bridge.cloud(operation(path, "GET"));
            signal?.throwIfAborted();
            if (!(value instanceof Uint8Array)) throw new Error("INVALID_SOURCE_BYTES");
            return new Response(new Uint8Array(value));
        },
        stream: (path, data, signal) => openDesktopStream(bridge, operation(path, "POST", data), signal),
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
    private attempts = new Map<string, string>();
    /**
     * The local report adapter is fixed to an already selected workspace, and every subsequent read still compares the
     * actual workspace in the Agent snapshot; public read-only properties only control the shared view's interaction
     * and cannot replace Node's authorization of raw evidence.
     */
    constructor(readonly workspaceId: string) {}
    private run(attemptId: string) {
        const run = this.attempts.get(attemptId);
        if (!run) throw new Error("ATTEMPT_NOT_FOUND");
        return run;
    }
    list: ReportAdapter["list"] = (query, signal) =>
        readLocal({ operation: "runPage", workspaceId: this.workspaceId, query }, signal);
    cases: ReportAdapter["cases"] = async (runId, query, signal) => {
        const page = await readLocal<S["ReportCasePageEnvelope"]["data"]>(
            { operation: "casesPage", workspaceId: this.workspaceId, runId, query },
            signal,
        );
        for (const row of page.items) for (const attempt of row.attempts) this.attempts.set(attempt.id, runId);
        return page;
    };
    header: ReportAdapter["header"] = (runId, signal) =>
        readLocal({ operation: "reportHeader", workspaceId: this.workspaceId, runId }, signal);
    report: ReportAdapter["report"] = async (runId, signal) => {
        const { finishedCaseCount: _, ...header } = await this.header(runId, signal);
        return { ...header, cases: [] };
    };
    display: ReportAdapter["display"] = (runId, attemptId, signal) =>
        readLocal({ operation: "reportDisplay", workspaceId: this.workspaceId, runId, attemptId }, signal);
    history: ReportAdapter["history"] = (attemptId, afterSequence, signal) =>
        readLocal(
            {
                operation: "reportEvents",
                workspaceId: this.workspaceId,
                runId: this.run(attemptId),
                attemptId,
                afterSequence,
            },
            signal,
        );
    artifacts: ReportAdapter["artifacts"] = (attemptId, query, signal) =>
        readLocal(
            { operation: "artifactPage", workspaceId: this.workspaceId, runId: this.run(attemptId), attemptId, query },
            signal,
        );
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
     * Native evidence actions carry the fixed local flag and registered Run association to the host, and save, Trace,
     * and screenshot form a limited action set; callers cannot add a path or custom program, nor change an existing
     * Attempt's ownership.
     */
    nativeArtifact: NonNullable<ReportAdapter["nativeArtifact"]> = async (
        attemptId,
        artifactId,
        action,
        signal,
        preferences,
    ) => {
        signal?.throwIfAborted();
        await bridge.artifact({
            local: true,
            runId: this.run(attemptId),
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
