export function reportDiagnosticTarget(params: URLSearchParams) {
    const failureCode = params.get("failureCode");
    const caseExecutionId = params.get("caseExecutionId");
    if (failureCode && !caseExecutionId) return { failureCode };
    if (caseExecutionId && !failureCode) return { caseExecutionId };
}

export type ReportDiagnosticTarget = NonNullable<ReturnType<typeof reportDiagnosticTarget>>;

export function reportOverviewSearch(params: URLSearchParams) {
    const overview = new URLSearchParams(params);
    overview.delete("failureCode");
    overview.delete("caseExecutionId");
    return overview;
}
