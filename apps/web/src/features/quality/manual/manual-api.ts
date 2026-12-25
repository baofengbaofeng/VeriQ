import type { PlatformComponents } from "@veriq/contracts";
import { pageQueryString, type PageQuery, type CollectionQuery } from "../../../lib/page-query";
import { request } from "../../../transport/api";

type Schemas = PlatformComponents["schemas"];
type Execution = Schemas["ManualExecutionDTO"];
type Assignment = Schemas["ManualExecutionCreate"];
type StepWrite = Schemas["ManualStepWrite"];

export type ManualOutcome = StepWrite["outcome"];
export const manualOutcomes = ["PASSED", "FAILED", "BLOCKED"] as const satisfies readonly ManualOutcome[];
export type ManualState = Execution["state"];
export const manualStates = {
    PENDING: ["Manual test pending", undefined],
    IN_PROGRESS: ["Manual test in progress", "warning"],
    PASSED: ["Manual test passed", "success"],
    FAILED: ["Manual test failed", "danger"],
    BLOCKED: ["Manual test blocked", "warning"],
} as const satisfies Record<ManualState, readonly [string, string | undefined]>;
export type ManualStep = NonNullable<Execution["steps"]>[number];
export type ManualTest = Execution & { steps: ManualStep[] };
export type ManualTestAssignment = Omit<Assignment, "requestId">;
export type ManualFilters = {
    assignees: { id: string; label: string }[];
    states: ManualState[];
    from: string;
    to: string;
};

type ManualListQuery = PageQuery &
    Pick<ManualFilters, "assignees" | "states"> &
    Pick<CollectionQuery<"/api/v1/workspaces/{workspaceId}/manual-tests">, "fromAt" | "toAt">;

export const manualTestId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$(?![\s\S])/i;

export function manualTestsApi(workspaceId: string) {
    const root = `/workspaces/${workspaceId}/manual-tests`;
    return {
        list: ({ assignees, states, ...params }: ManualListQuery, signal: AbortSignal) =>
            request<Schemas["ManualExecutionPageEnvelope"]["data"]>(
                root +
                    pageQueryString({
                        ...params,
                        assigneeIds: assignees
                            .map(({ id }) => id)
                            .sort()
                            .join(","),
                        states: [...states].sort().join(","),
                    }),
                "GET",
                undefined,
                signal,
            ),
        detail: (id: string, signal: AbortSignal) => request<ManualTest>(`${root}/${id}`, "GET", undefined, signal),
        assign: (data: Assignment, signal: AbortSignal) => request<ManualTest>(root, "POST", data, signal),
        saveStep: (id: string, number: number, result: StepWrite, signal: AbortSignal) =>
            request<ManualTest>(`${root}/${id}/steps/${number}`, "PUT", result, signal),
        complete: (id: string, data: Schemas["ManualExecutionComplete"], signal: AbortSignal) =>
            request<ManualTest>(`${root}/${id}/complete`, "POST", data, signal),
    };
}

export type ManualTestsApi = ReturnType<typeof manualTestsApi>;
