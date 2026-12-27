export type ReportDiagnosticTarget =
    | { failureCode: string; caseExecutionId?: never; attemptId?: never }
    | { caseExecutionId: string; attemptId?: string; failureCode?: never };

export function reportDiagnosticTarget(params: URLSearchParams): ReportDiagnosticTarget | undefined {
    // A retry target identifies one case. Combining it with a failure group
    // makes the intended drill-down ambiguous, so leave the overview active.
    const failureCode = params.get("failureCode");
    const caseExecutionId = params.get("caseExecutionId");
    if (failureCode && !caseExecutionId) return { failureCode };
    if (caseExecutionId && !failureCode) return { caseExecutionId, attemptId: params.get("attemptId") || undefined };
}

export function reportAttemptLocation(workspaceId: string, runId: string, caseExecutionId: string, attemptId?: string) {
    const search = new URLSearchParams({ workspaceId, runId, caseExecutionId });
    if (attemptId) search.set("attemptId", attemptId);
    return { pathname: "/reports", search: search.toString() };
}

export function reportOverviewSearch(params: URLSearchParams) {
    const overview = new URLSearchParams(params);
    overview.delete("failureCode");
    overview.delete("caseExecutionId");
    overview.delete("attemptId");
    return overview;
}
