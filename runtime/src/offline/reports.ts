/**
 * This file projects local reports into the shared LocalReportAdapter shape for the host to read structured reports,
 * without introducing browser-side dependencies (reports).
 */

/**
 * The host reads records from local storage by workspace and run, then projects them into the report fields defined by
 * the shared LocalReportAdapter interface.
 */
import { requirePresent } from "@veriq/contracts/required";
import { join } from "node:path";
import type { PlatformComponents, JsonValue, ReportDisplayV1 } from "@veriq/contracts";
import { validateSchema } from "@veriq/contracts";
import { type LocalPageQuery, projectPage } from "../host/page-query.ts";
import { LocalStore } from "./store.ts";
import { readBoundedFile } from "../host/private-files.ts";
import { sha256 } from "../execution/release.ts";
type S = PlatformComponents["schemas"];
/**
 * The public interface LocalReportSnapshot describes a locally readable report projection aligned with the shared
 * adapter, avoiding the UI touching SQLite paths directly.
 */
export interface LocalReportSnapshot {
    workspaceId: string;
    reports: S["RunReportDTO"][];
    history: Record<string, S["ReportEventDTO"][]>;
    displays: Record<string, S["ReportDisplayDTO"]>;
    artifacts: Record<string, S["ReportArtifactDTO"][]>;
}
const blocked = {
    passed: false,
    reasons: ["OFFLINE_IMPORT", "REVOCATION_UNKNOWN", "RESULT_AUTHENTICITY_UNVERIFIED"],
};
type ReportCases = S["RunReportDTO"]["cases"];

function groupCases(
    { result, running, activeAttemptId }: ReturnType<LocalStore["reportCheckpoint"]>,
    includeAttempts: boolean,
): ReportCases {
    const cases = new Map<string, ReportCases[number]>();
    for (const attempt of result.attempts) {
        const active = attempt.attemptId === activeAttemptId;
        const caseId = attempt.execution?.caseExecutionId ?? attempt.attemptId;
        let item = cases.get(caseId);
        if (!item) {
            item = {
                id: caseId,
                caseVersionId: attempt.caseVersionId,
                state: "FINISHED",
                outcome: null,
                provenance: {
                    source: "OFFLINE_IMPORT",
                    dirty: result.dirty,
                    revocationStatus: result.revocationStatus,
                    actualEnvironment: result.actualEnvironment as unknown as JsonValue,
                },
                attempts: [],
            };
            cases.set(caseId, item);
        }
        if (active) {
            item.state = "RUNNING";
            item.outcome = null;
        } else if (item.state !== "RUNNING") {
            item.outcome = attempt.attemptNo === 2 && attempt.outcome === "PASSED" ? "UNSTABLE" : attempt.outcome;
        }
        if (!includeAttempts) continue;
        /**
         * The report projects only the actual scope declared by a persistent Attempt; a missing field is still
         * historically undeclared; the scope does not change the business result, cleanup status, or offline
         * gate, and does not infer a Mac or all-descendant guarantee from the processStopped default.
         */
        item.attempts.push({
            id: attempt.attemptId,
            attemptNo: attempt.attemptNo,
            runtimeId: null,
            phase: active ? "RUNNING" : "FINISHED",
            outcome: active ? null : attempt.outcome,
            facts: {
                ...(!active ? { outcome: attempt.outcome } : {}),
                cleanup: attempt.cleanupStatus,
                processStopped: attempt.processStopped ?? false,
                ...(attempt.processStopScope !== undefined ? { processStopScope: attempt.processStopScope } : {}),
                ...(attempt.failureCode ? { errorCode: attempt.failureCode } : {}),
                ...(attempt.diagnostics ? { diagnostics: attempt.diagnostics as unknown as JsonValue } : {}),
            },
            createdAt: result.startedAt,
            activatedAt: null,
            finishedAt: running ? null : result.finishedAt,
            lastSequence: 0,
            provenance: {
                source: "OFFLINE_IMPORT",
                deviceId: result.deviceId,
                trustStatus: result.trustStatus,
                dirty: result.dirty,
                revocationStatus: result.revocationStatus,
            },
            gateAtExecution: blocked,
            gateNow: blocked,
            compensations: [],
        });
    }
    return [...cases.values()];
}

function loadSequences(store: LocalStore, workspace: string, runId: string, cases: ReportCases) {
    const attempts = cases.flatMap((item) => item.attempts);
    const sequences = store.lastSequences(
        workspace,
        runId,
        attempts.map((attempt) => attempt.id),
    );
    for (const attempt of attempts) attempt.lastSequence = sequences.get(attempt.id) ?? 0;
}

/**
 * The public class LocalReports projects report snapshots from LocalStore and reads raw evidence bytes within the
 * authorized scope (LocalReports/INVALID_REPORT_DISPLAY).
 */
export class LocalReports {
    constructor(
        private root: string,
        private authorizeRaw: (workspaceId: string) => boolean,
    ) {}
    /**
     * Keep retries together and hydrate event positions only after selecting the authorized page.
     */
    async casesPage(
        workspaceId: string,
        runId: string,
        page: LocalPageQuery,
        caseId?: string,
        status?: S["ReportCaseStatus"],
    ) {
        const store = await LocalStore.open(this.root);
        try {
            const cases = groupCases(store.reportCheckpoint(workspaceId, runId), true);
            const selected = projectPage(
                cases.filter(
                    (row) =>
                        (caseId === undefined || caseId === row.id) &&
                        (status === undefined || status === (row.outcome ?? row.state)),
                ),
                page,
                (row) => [row.id, row.caseVersionId, row.state, row.outcome],
                (a, b) => a.id.localeCompare(b.id),
                { state: (row) => row.state, outcome: (row) => row.outcome },
            );
            loadSequences(store, workspaceId, runId, selected.items);
            return selected;
        } finally {
            store.close();
        }
    }

    /**
     * The public method snapshot assembles a local report projection by workspace and Run for desktop/CLI display
     * without exposing database paths (snapshot/INVALID_REPORT_DISPLAY).
     */
    async snapshot(
        workspaceId: string,
        runId: string,
        selection?: { section: "reportHeader" | "artifactPage" | "reportDisplay"; attemptId?: string },
    ): Promise<LocalReportSnapshot> {
        const store = await LocalStore.open(this.root);
        try {
            const checkpoint = store.reportCheckpoint(workspaceId, runId);
            const { result, rawRetired, running } = checkpoint;
            const report: S["RunReportDTO"] = {
                run: {
                    id: runId,
                    workspaceId,
                    source: "OFFLINE_IMPORT",
                    state: running ? "RUNNING" : "FINISHED",
                    ...(running ? {} : { outcome: result.outcome }),
                    snapshotHash: result.manifestSha256,
                    createdAt: result.startedAt,
                    triggerKind: "OFFLINE_IMPORT",
                    gateAtExecution: false,
                    gateNow: false,
                },
                cases: [],
                gateAtExecution: blocked,
                gateNow: blocked,
                statistics: {
                    caseCount: 0,
                    firstPassCount: 0,
                    retryPassCount: 0,
                    infrastructureErrorCount: 0,
                },
            };
            const snapshot: LocalReportSnapshot = {
                workspaceId,
                reports: [report],
                history: {},
                displays: {},
                artifacts: {},
            };
            report.cases = groupCases(checkpoint, selection?.section !== "reportHeader");
            if (!selection) loadSequences(store, workspaceId, runId, report.cases);
            for (const attempt of result.attempts) {
                if (selection && selection.attemptId !== attempt.attemptId) continue;
                if (!selection)
                    snapshot.history[attempt.attemptId] = store
                        .events(workspaceId, runId, attempt.attemptId, 0, 10000)
                        .map((e) => ({
                            ...e,
                            payload: e.payload as unknown as JsonValue,
                            valuesAvailable: true,
                        }));
                if (!selection || selection.section === "artifactPage")
                    snapshot.artifacts[attempt.attemptId] = attempt.artifacts
                        .filter((f) => f.artifactId && f.kind)
                        .map((f) => ({
                            id: requirePresent(f.artifactId),
                            attemptId: attempt.attemptId,
                            sha256: f.sha256,
                            sizeBytes: f.sizeBytes,
                            kind: requirePresent(f.kind),
                            sensitivity: "CREDENTIAL_RESTRICTED",
                            state:
                                rawRetired || store.artifactRetired(workspaceId, runId, attempt.attemptId, f)
                                    ? "EXPIRED"
                                    : "AVAILABLE",
                        }));
                if (selection && selection.section !== "reportDisplay") continue;
                const environment = Object.fromEntries(
                    Object.entries(result.actualEnvironment).filter(
                        ([k, v]) =>
                            ["baseURL", "apiBaseURL", "locale", "timezone"].includes(k) && typeof v === "string",
                    ),
                ) as Record<string, string>;
                let display: S["ReportDisplayDTO"] = {
                    display: null,
                    metadataStatus: "ABSENT",
                    environment,
                };
                try {
                    const raw = await readBoundedFile(
                        join(this.root, "work", attempt.attemptId, "metadata/report-display.json"),
                        1024 * 1024,
                    );
                    const metadata = JSON.parse(raw.toString()) as ReportDisplayV1;
                    if (validateSchema("ReportDisplayV1", metadata).length) throw new Error("INVALID_REPORT_DISPLAY");
                    const selected = metadata.cases.find((c) => c.caseVersionId === attempt.caseVersionId);
                    if (selected) display = { display: selected, metadataStatus: "AVAILABLE", environment };
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                }
                snapshot.displays[attempt.attemptId] = display;
            }
            report.statistics = {
                caseCount: report.cases.length,
                firstPassCount: result.attempts.filter((a) => a.attemptNo === 1 && a.outcome === "PASSED").length,
                retryPassCount: result.attempts.filter((a) => a.attemptNo === 2 && a.outcome === "PASSED").length,
                infrastructureErrorCount: result.attempts.filter((a) => a.outcome === "ERROR").length,
            };
            return snapshot;
        } finally {
            store.close();
        }
    }
    /**
     * Authorize the exact descriptor before opening the file and recheck access and retirement after I/O.
     * A native preview also requires the corresponding evidence kind before reading any bytes.
     */
    async readArtifact(
        workspaceId: string,
        runId: string,
        attemptId: string,
        artifactId: string,
        action: "trace" | "preview" | "save" | "raw",
    ) {
        if (!this.authorizeRaw(workspaceId)) throw new Error("RAW_EVIDENCE_FORBIDDEN");
        if (validateSchema("Id", attemptId).length) throw new Error("LOCAL_ARTIFACT_NOT_FOUND");
        const store = await LocalStore.open(this.root);
        try {
            const artifact = store.artifact(workspaceId, runId, attemptId, artifactId);
            if (!/^[-a-zA-Z0-9_.]{1,240}$/.test(artifact.path) || [".", ".."].includes(artifact.path))
                throw new Error("LOCAL_ARTIFACT_NOT_FOUND");
            if (action !== "raw" && !artifact.kind) throw new Error("LOCAL_ARTIFACT_NOT_FOUND");
            if (action === "trace" && artifact.kind !== "TRACE") throw new Error("TRACE_REQUIRED");
            if (action === "preview" && artifact.kind !== "SCREENSHOT") throw new Error("SCREENSHOT_REQUIRED");
            const checkAccess = () => {
                if (!this.authorizeRaw(workspaceId)) throw new Error("RAW_EVIDENCE_FORBIDDEN");
                if (store.artifactRetired(workspaceId, runId, attemptId, artifact))
                    throw new Error("LOCAL_ARTIFACT_EXPIRED");
            };
            checkAccess();
            const bytes = await readBoundedFile(
                join(this.root, "work", attemptId, "evidence", artifact.path),
                32 * 1024 * 1024,
            );
            checkAccess();
            if (bytes.length !== artifact.sizeBytes || sha256(bytes) !== artifact.sha256)
                throw new Error("LOCAL_ARTIFACT_CHANGED");
            return { artifact, bytes };
        } finally {
            store.close();
        }
    }

    // Upload callers only consume bytes and retain their original descriptor.
    async readRaw(workspaceId: string, runId: string, attemptId: string, artifactId: string): Promise<Buffer> {
        return (await this.readArtifact(workspaceId, runId, attemptId, artifactId, "raw")).bytes;
    }
}
