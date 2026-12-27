export interface Limits {
    revision: number;
    limit: number;
    dynamic: boolean;
    memoryMiB: number;
    diskMiB: number;
    transfers: number;
}

export interface Slot {
    slot: number;
    state: "idle" | "preparing" | "running" | "stopping" | "reconciling" | "quarantined" | "draining";
    attempt?: string;
    generation?: number;
    name?: string;
    startedAt?: string;
    heartbeat?: string;
    cpuPercent?: number;
    memoryMiB?: number;
    reason?: string | null;
    reportId?: string;
}

export interface Scope {
    user: string;
    workspace: string;
    device: string;
}

export interface Snapshot extends Scope {
    snapshotVersion: string;
    readOnly?: boolean;
    online: boolean;
    paused: boolean;
    updatedAt: string;
    running: number;
    available: number;
    quarantined: number;
    reason?: string | null;
    cpuPercent?: number;
    memoryMiB?: number;
    diskMiB?: number;
    uploadBacklog: number;
    effective: number;
    quota: number;
    settings: Limits;
    slots: Slot[];
}

export type AgentRequest =
    | { op: "status" | "pause" | "resume" }
    | { op: "cancel"; slot: number; attempt: string; generation: number; state: Slot["state"] }
    | { op: "configure"; settings: Limits };

/**
 * A read-only projection of the selected attempt's original report.
 */
export interface AttemptReport {
    attemptId: string;
    jobId: string;
    runId: string;
    phase: string;
    outcome?: string | null;
    evidence: string;
    capacity: string;
    eventCount: number;
    receipt?: string | null;
}
