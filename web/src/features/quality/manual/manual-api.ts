import type { PlatformComponents } from "@veriq/contracts";
import { pageQueryString, type PageQuery } from "../../../lib/page-query";
import { request } from "../../../transport/api";

type Schemas = PlatformComponents["schemas"];
type Execution = Schemas["ManualExecutionDTO"];
type Assignment = Schemas["ManualExecutionCreate"];
type StepWrite = Schemas["ManualStepWrite"];

export type ManualOutcome = StepWrite["outcome"];
export const manualOutcomes = ["PASSED", "FAILED", "BLOCKED"] as const satisfies readonly ManualOutcome[];
export type ManualState = Execution["state"];
export type ManualStep = NonNullable<Execution["steps"]>[number];
export type ManualTest = Execution & { steps: ManualStep[] };
export type ManualTestAssignment = Omit<Assignment, "requestId">;

export const manualTestIdPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
export const manualTestId = new RegExp(`^${manualTestIdPattern}$`);

export function manualTestsApi(workspaceId: string) {
    const root = `/workspaces/${workspaceId}/manual-tests`;
    return {
        list: (params: PageQuery, signal: AbortSignal) =>
            request<Schemas["ManualExecutionPageEnvelope"]["data"]>(
                root + pageQueryString(params),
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
