import type { Page } from "@playwright/test";

export interface ManagedSummary {
    businessOutcome: string;
    retrySafety: string;
    cleanupStatus: string;
    truncated: boolean;
    locations?: {
        v: 1;
        steps: {
            node: number;
            refs: number[];
            children: { node: number; refs: number[]; status: string; durationMs: number; assertions: string[] }[];
        }[];
    };
    steps: { status: string; durationMs: number; assertions: string[] }[];
}

export declare function run(
    page: Page,
    artifact: unknown,
    message: unknown,
    readHttpDataset?: unknown,
    capture?: unknown,
): Promise<{ outcome: "PASSED" | "FAILED" | "ERROR"; summary: ManagedSummary; result: unknown }>;
