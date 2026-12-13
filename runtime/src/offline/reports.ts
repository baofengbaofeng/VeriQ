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
import type { OfflineResultV1, PlatformComponents, JsonValue, ReportDisplayV1 } from "@veriq/contracts";
import { validateSchema } from "@veriq/contracts";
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
     * The public method snapshot assembles a local report projection by workspace and Run for desktop/CLI display
     * without exposing database paths (snapshot/INVALID_REPORT_DISPLAY).
     */
    async snapshot(
        workspaceId: string,
        runId: string,
        selection?: { section: "reportHeader" | "casesPage" | "artifactPage" | "reportDisplay"; attemptId?: string },
    ): Promise<LocalReportSnapshot> {
        const store = await LocalStore.open(this.root);
        try {
            const result = store.result(workspaceId, runId),
                rawRetired = store.rawRetired(workspaceId, runId),
                state = store.runState(workspaceId, runId);
            const report: S["RunReportDTO"] = {
                run: {
                    id: runId,
                    workspaceId,
                    source: "OFFLINE_IMPORT",
                    state: state === "RUNNING" ? "RUNNING" : "FINISHED",
                    outcome: result.outcome,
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
            const cases = new Map<string, S["RunReportDTO"]["cases"][number]>();
            for (const attempt of result.attempts) {
                const caseId = attempt.execution?.caseExecutionId ?? attempt.attemptId;
                let item = cases.get(caseId);
                if (!item) {
                    item = {
                        id: caseId,
                        caseVersionId: attempt.caseVersionId,
                        state: report.run.state,
                        outcome: attempt.outcome,
                        provenance: {
                            source: "OFFLINE_IMPORT",
                            dirty: result.dirty,
                            revocationStatus: result.revocationStatus,
                            actualEnvironment: result.actualEnvironment as unknown as JsonValue,
                        },
                        attempts: [],
                    };
                    cases.set(caseId, item);
                    report.cases.push(item);
                }
                item.outcome = attempt.attemptNo === 2 && attempt.outcome === "PASSED" ? "UNSTABLE" : attempt.outcome;
                if (selection?.section === "reportHeader") continue;
                const events = selection ? [] : store.events(workspaceId, runId, attempt.attemptId, 0, 10000);
                /**
                 * The report projects only the actual scope declared by a persistent Attempt; a missing field is still
                 * historically undeclared; the scope does not change the business result, cleanup status, or offline
                 * gate, and does not infer a Mac or all-descendant guarantee from the processStopped default.
                 */
                item.attempts.push({
                    id: attempt.attemptId,
                    attemptNo: attempt.attemptNo,
                    runtimeId: null,
                    phase: state === "RUNNING" ? "RUNNING" : "FINISHED",
                    outcome: attempt.outcome,
                    facts: {
                        outcome: attempt.outcome,
                        cleanup: attempt.cleanupStatus,
                        processStopped: attempt.processStopped ?? false,
                        ...(attempt.processStopScope !== undefined
                            ? { processStopScope: attempt.processStopScope }
                            : {}),
                        ...(attempt.failureCode ? { errorCode: attempt.failureCode } : {}),
                        ...(attempt.diagnostics ? { diagnostics: attempt.diagnostics as unknown as JsonValue } : {}),
                    },
                    createdAt: result.startedAt,
                    activatedAt: null,
                    finishedAt: state === "RUNNING" ? null : result.finishedAt,
                    lastSequence: store.lastSequence(workspaceId, runId, attempt.attemptId),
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
                if (selection && selection.attemptId !== attempt.attemptId) continue;
                if (!selection)
                    snapshot.history[attempt.attemptId] = events.map((e) => ({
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
            if (selection?.section === "reportHeader") report.cases = [];
            return snapshot;
        } finally {
            store.close();
        }
    }
    /**
     * The public method readRaw reads the raw bytes of the specified evidence after ownership validation, and fails
     * closed immediately on unauthorized access or an unknown artifact (readRaw/RAW_EVIDENCE_FORBIDDEN).
     */
    async readRaw(workspaceId: string, runId: string, attemptId: string, artifactId: string): Promise<Buffer> {
        if (!this.authorizeRaw(workspaceId)) throw new Error("RAW_EVIDENCE_FORBIDDEN");
        const store = await LocalStore.open(this.root);
        let result: OfflineResultV1;
        try {
            result = store.result(workspaceId, runId);
            const selected = result.attempts
                .find((attempt) => attempt.attemptId === attemptId)
                ?.artifacts.find((file) => file.artifactId === artifactId);
            if (
                store.rawRetired(workspaceId, runId) ||
                (selected && store.artifactRetired(workspaceId, runId, attemptId, selected))
            )
                throw new Error("LOCAL_ARTIFACT_EXPIRED");
        } finally {
            store.close();
        }
        const attempt = result.attempts.find((a) => a.attemptId === attemptId),
            artifact = attempt?.artifacts.find((a) => a.artifactId === artifactId);
        if (!artifact || !/^[-a-zA-Z0-9_.]{1,240}$/.test(artifact.path)) throw new Error("LOCAL_ARTIFACT_NOT_FOUND");
        const bytes = await readBoundedFile(
            join(this.root, "work", attemptId, "evidence", artifact.path),
            32 * 1024 * 1024,
        );
        if (bytes.length !== artifact.sizeBytes || sha256(bytes) !== artifact.sha256)
            throw new Error("LOCAL_ARTIFACT_CHANGED");
        return bytes;
    }
}
