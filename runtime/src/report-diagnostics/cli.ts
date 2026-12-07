import { Option, type Command } from "commander";
import {
    employeeWorkspaceClient,
    workspaceListOptions,
    workspaceQuery,
    type WorkspaceListOptions,
} from "../cli/employee-workspace.ts";

/**
 * Read the current cloud Run diagnostics page with an employee token on stdin.
 */
export function registerReportDiagnostics(program: Command, signal: AbortSignal): void {
    const request = employeeWorkspaceClient(signal, "REPORT_DIAGNOSTICS_REQUEST_FAILED");
    const report = program.command("report").description("Read cloud Run reports with employee OAuth");
    workspaceListOptions(
        report.command("diagnostics").description("Read a Run diagnostics page and print JSON"),
        "Search diagnostics",
    )
        .requiredOption("--run-id <id>", "Run UUID")
        .addOption(
            new Option("--kind <kind>", "Diagnostic category")
                .choices(["ALL", "FAILURE", "RETRY_RECOVERY"])
                .makeOptionMandatory(),
        )
        .action(async (options: WorkspaceListOptions & { runId: string; kind: string }) => {
            const query = workspaceQuery(options);
            query.set("kind", options.kind);
            await request(options, {
                method: "GET",
                path: "/api/v1/workspaces/{workspaceId}/runs/{runId}/diagnostics",
                params: { runId: options.runId },
                query,
            });
        });
}
